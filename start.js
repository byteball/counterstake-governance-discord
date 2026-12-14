const { ethers } = require('ethers');
const DAG = require('aabot/dag.js');
const conf = require('ocore/conf.js');
const network = require('ocore/network.js');
const eventBus = require('ocore/event_bus.js');
const lightWallet = require('ocore/light_wallet.js');
const walletGeneral = require('ocore/wallet_general.js');
const governanceEvents = require('governance_events/governance_events.js');
const governanceDiscord = require('governance_events/governance_discord.js');
const migration = require('./migration');
const evm = require('./evm');
const { isAfterScanStartDate } = require('./utils/scanStartDateFilter');
const ObyteLeaderMonitor = require('./alerts/ObyteLeaderMonitor');

var assocGovernanceAAs = {};
var assocCounterstakeAAs = {};

lightWallet.setLightVendorHost(conf.hub);

eventBus.once('connected', function(ws){
	network.initWitnessesIfNecessary(ws, start);
});

async function start(){
	await discoverGovernanceAas();
	watchBaseGovernanceAas();
	new ObyteLeaderMonitor({
		getGovernanceAAs: () => assocGovernanceAAs,
		getCounterstakeAAs: () => assocCounterstakeAAs,
	}).start();
	eventBus.on('connected', function(){
		watchBaseGovernanceAas();
	});
	lightWallet.refreshLightClientHistory();
	setInterval(discoverGovernanceAas, 24*3600*1000); // everyday check
	await migration.init()
	await evm.init();
}

function watchBaseGovernanceAas() {
	conf.governance_export_base_AAs
	.concat(conf.governance_import_base_AAs)
	.forEach((address) => {
		network.addLightWatchedAa(address, null, console.log);
	});
}

function formatParamValue(name, value, main_aa){
	if (!['min_stake', 'large_threshold'].includes(name) || value === undefined || value === null)
		return value;
	if (!Number.isInteger(main_aa.stake_decimals) || main_aa.stake_decimals < 0 || !/^\d+$/.test(String(value)))
		return value;
	const amount = ethers.formatUnits(String(value), main_aa.stake_decimals);
	return main_aa.stake_symbol ? `${amount} ${main_aa.stake_symbol}` : amount;
}

eventBus.on('aa_response', async function(objResponse){
	if(objResponse.response.error)
		return console.log('ignored response with error: ' + objResponse.response.error);
	if (assocGovernanceAAs[objResponse.aa_address]){
		const governance_aa = assocGovernanceAAs[objResponse.aa_address];
		const main_aa = assocCounterstakeAAs[governance_aa.main_aa];

		const event = await governanceEvents.treatResponseFromGovernanceAA(objResponse, main_aa.asset);
		if (!isAfterScanStartDate(event.timestamp, conf.scan_start_date))
			return;
		if (event.value !== undefined)
			event.value = formatParamValue(event.name, event.value, main_aa);
		if (event.leader_value !== undefined)
			event.leader_value = formatParamValue(event.name, event.leader_value, main_aa);

		const aa_name = main_aa.aa_address + ' - ' + main_aa.symbol + ' on Obyte (' + (governance_aa.is_import ? 'import' : 'export') + ')';
		governanceDiscord.announceEvent(aa_name, main_aa.symbol, main_aa.decimals, conf.counterstake_base_url + main_aa.aa_address, event);
	}
});

async function discoverGovernanceAas(){
	const rows = await DAG.getAAsByBaseAAs(conf.governance_export_base_AAs.concat(conf.governance_import_base_AAs));
	await Promise.all(rows.map(indexAndWatchGovernanceAA));
}

async function indexAndWatchGovernanceAA(governanceAA){
	const isImport = conf.governance_import_base_AAs.includes(governanceAA.definition[1].base_aa);
	const mainAAAddress = governanceAA.definition[1].params[isImport ? 'import_aa' : 'export_aa'];

	await indexAllCounterstakeAaParams(mainAAAddress, isImport);
	const params = governanceAA.definition[1].params || {};
	assocGovernanceAAs[governanceAA.address] = {
		main_aa: mainAAAddress,
		is_import: isImport,
		challenging_period: Number(params.challenging_period) || 3*24*3600, // $challenging_period = params.challenging_period OTHERWISE 3*24*3600
	}

	await new Promise(resolve => walletGeneral.addWatchedAddress(governanceAA.address, resolve));
}

async function indexAllCounterstakeAaParams(mainAAAddress, isImport){
	const mainAADefinition = await DAG.readAADefinition(mainAAAddress);
	const params = mainAADefinition[1].params;
	const asset = isImport ? (await DAG.readAAStateVar(mainAAAddress, "asset")) : (params.asset || 'base');
	const decimals = asset == 'base' ? 9 : params.asset_decimals;
	const governance_aa = await DAG.readAAStateVar(mainAAAddress, "governance_aa");
	const symbol = asset == 'base' ? 'GB' : await DAG.readAAStateVar(conf.token_registry_AA_address, 'a2s_' + asset);
	const stake_asset = isImport ? (params.stake_asset || 'base') : asset;
	const stake_decimals = stake_asset == 'base' ? 9 : (isImport ? params.stake_asset_decimals : decimals);
	const stake_symbol = stake_asset == 'base'
		? 'GB'
		: (stake_asset === asset ? symbol : await DAG.readAAStateVar(conf.token_registry_AA_address, 'a2s_' + stake_asset));

	assocCounterstakeAAs[mainAAAddress] = {
		aa_address: mainAAAddress,
		governance_aa: governance_aa,
		asset: asset,
		decimals: decimals,
		symbol: symbol,
		stake_decimals: stake_decimals,
		stake_symbol: stake_symbol
	}
}

function handleJustsaying(ws, subject, body) {
	switch (subject) {
		case 'light/have_updates':
			lightWallet.refreshLightClientHistory();
			break;
	}
}
eventBus.on("message_for_light", handleJustsaying);

process.on('unhandledRejection', up => { throw up });
