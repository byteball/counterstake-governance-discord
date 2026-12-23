const axios = require('axios');
const sleep = require('../../utils/sleep');
const getErrorMessage = require('../../utils/getErrorMessage');
const stringifyWithBigInt = require('../../utils/stringifyWithBigInt');

const SQD_REQUEST_INTERVAL_MS = 550;
const DEFAULT_RATE_LIMIT_DELAY_MS = 10000;
const DEFAULT_MAX_RETRIES = 20;
const DEFAULT_RETRY_DELAY_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const SQD_PORTAL_BASE_URL = 'https://portal.sqd.dev/datasets';
const SQD_REQUEST_OPTIONS = {
	headers: { 'Content-Type': 'application/json' },
	responseType: 'text',
	timeout: DEFAULT_REQUEST_TIMEOUT_MS,
};

let nextRequestAt = 0;
let queue = Promise.resolve();
const streamCooldownUntil = new Map();

function getResponseText(data) {
	return typeof data === 'string' ? data : stringifyWithBigInt(data || '');
}

function isTransientSqdText(data) {
	const text = getResponseText(data);
	return text.includes('rate_limit_error') || text.includes('availability_error');
}

function getRetryAfterMs(error, fallbackMs = DEFAULT_RATE_LIMIT_DELAY_MS) {
	const retryAfter = String(error?.response?.headers?.['retry-after'] ?? '').trim();
	if (!retryAfter) return fallbackMs;
	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds)) return Math.max(seconds * 1000, SQD_REQUEST_INTERVAL_MS);
	const date = Date.parse(retryAfter);
	if (Number.isFinite(date)) return Math.max(date - Date.now(), SQD_REQUEST_INTERVAL_MS);
	return fallbackMs;
}

function scheduleSqdRequest(request) {
	const run = queue.then(async () => {
		let delay = nextRequestAt - Date.now();
		while (delay > 0) {
			await sleep(delay / 1000);
			delay = nextRequestAt - Date.now();
		}
		nextRequestAt = Date.now() + SQD_REQUEST_INTERVAL_MS;
		try {
			return await request();
		} catch (error) {
			if (error?.response?.status === 429) {
				nextRequestAt = Math.max(nextRequestAt, Date.now() + getRetryAfterMs(error));
			}
			throw error;
		}
	});
	queue = run.catch(() => {});
	return run;
}

function parseSqdBlocks(data, fromBlock, source) {
	const text = typeof data === 'string' ? data.trim() : '';
	const blocks = Array.isArray(data) ? data
		: !text ? []
		: text.startsWith('[') ? JSON.parse(text)
		: text.split('\n').filter(Boolean).map(line => JSON.parse(line));
	if (!Array.isArray(blocks)) throw Error(`${source} response is not an array`);
	let lastBlockNumber = fromBlock - 1;
	for (const block of blocks) {
		const blockNum = block?.header?.number;
		if (!Number.isInteger(blockNum) || blockNum < 0) throw Error(`${source} response missing block number`);
		if (blockNum > lastBlockNumber) lastBlockNumber = blockNum;
	}
	if (lastBlockNumber < fromBlock) throw Error(`${source} returned ${blocks.length} blocks without advancing from ${fromBlock}`);
	return { blocks, lastBlockNumber };
}

async function fetchSqdBlocks(dataset, body, logContext) {
	for (let attempt = 0; ; ) {
		const bSkipStream = (streamCooldownUntil.get(dataset) || 0) > Date.now();
		let response = null;
		let streamError = null;
		let source;

		try {
			if (!bSkipStream) {
				source = 'finalized-stream';
				try {
					response = await scheduleSqdRequest(() => (
						axios.post(`${SQD_PORTAL_BASE_URL}/${dataset}/finalized-stream`, body, SQD_REQUEST_OPTIONS)
					));
				} catch (e) {
					const st = e?.response?.status;
					if (!st || st === 429 || (st !== 503 && st !== 529 && !isTransientSqdText(e.response.data))) throw e;
					const cooldownMs = Math.max(getRetryAfterMs(e), 5000);
					streamCooldownUntil.set(dataset, Math.max(streamCooldownUntil.get(dataset) || 0, Date.now() + cooldownMs));
					console.log(`SQD finalized-stream ${dataset} overloaded (${st}), cooling down ${Math.ceil(cooldownMs / 1000)}s and falling back to worker`);
					streamError = e;
				}
			}

			if (!response) {
				let workerUnavailable = false;
				try {
					source = 'worker GET';
					const workerRes = await scheduleSqdRequest(() => axios.get(
						`${SQD_PORTAL_BASE_URL}/${dataset}/${body.fromBlock}/worker`,
						{ timeout: DEFAULT_REQUEST_TIMEOUT_MS, responseType: 'text' }
					));
					if (workerRes.status === 204) {
						workerUnavailable = true;
					} else {
						const workerUrl = String(workerRes.data || '').trim();
						if (!workerUrl.startsWith(`${SQD_PORTAL_BASE_URL}/`)) throw Error(`bad SQD worker URL ${workerUrl}`);
						source = 'worker';
						response = await scheduleSqdRequest(() => axios.post(workerUrl, body, SQD_REQUEST_OPTIONS));
						if (response.status === 204) workerUnavailable = true;
					}
				} catch (e) {
					const st = e?.response?.status;
					if ((st === 503 && getResponseText(e.response.data).includes('no_workers'))
						|| (source === 'worker' && (st === 404 || st === 410))) {
						workerUnavailable = true;
					} else {
						throw e;
					}
				}
				if (workerUnavailable) {
					streamCooldownUntil.delete(dataset);
					if (bSkipStream) {
						console.log(`SQD ${source} ${dataset} at ${body.fromBlock} unavailable, cleared stream cooldown and retrying finalized-stream`);
						continue;
					}
					throw streamError;
				}
			}

			if (response.status === 204) return { status: 204, blocks: [], lastBlockNumber: null };
			const { blocks, lastBlockNumber } = parseSqdBlocks(response.data, body.fromBlock, source);
			return { status: response.status, blocks, lastBlockNumber };
		} catch (e) {
			const status = e?.response?.status;
			if (status >= 400 && status < 500 && status !== 429 && !isTransientSqdText(e.response.data)) throw e;
			if (attempt >= DEFAULT_MAX_RETRIES) {
				console.log(`${logContext} failed after ${attempt + 1} attempts`, getErrorMessage(e));
				throw e;
			}
			attempt += 1;
			const delayMs = Math.max(getRetryAfterMs(e, 0), Math.min(60000, DEFAULT_RETRY_DELAY_MS * 2 ** (attempt - 1)));
			console.log(`${logContext} retry`, attempt, getErrorMessage(e));
			await sleep(delayMs / 1000);
		}
	}
}

module.exports = {
	fetchSqdBlocks,
};
