// Run with node --test and LIGTAS_MOBILE_PATH / LIGTAS_WEB_PATH pointing to the application roots.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const mobile = process.env.LIGTAS_MOBILE_PATH || path.resolve(__dirname, '../../ligtas-mobile');
const web = process.env.LIGTAS_WEB_PATH || path.resolve(__dirname, '../../ligtas-web/main-file');
const ts = createRequire(path.join(mobile, 'package.json'))('typescript');
const source = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

function loadAdapter(root, entry) {
  const loaded = new Map();
  function load(filename) {
    if (!path.extname(filename)) filename = ['.ts', '.js', '.json'].map(ext => filename + ext).find(fs.existsSync);
    if (!filename) throw new Error('Missing adapter dependency');
    if (loaded.has(filename)) return loaded.get(filename).exports;
    const module = { exports: {} };
    loaded.set(filename, module);
    if (filename.endsWith('.json')) module.exports = JSON.parse(source(filename));
    else {
      const compiled = ts.transpileModule(source(filename), {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true }, fileName: filename,
      }).outputText;
      new Function('exports', 'require', 'module', compiled)(module.exports, name => {
        if (name.startsWith('@/')) return load(path.join(root, 'src', name.slice(2)));
        if (!name.startsWith('.')) throw new Error('Unexpected adapter dependency: ' + name);
        return load(path.resolve(path.dirname(filename), name));
      }, module);
    }
    return module.exports;
  }
  return load(path.join(root, entry));
}

const contracts = {
  floodCoverage: 'backend src/services/floodCoverage.ts',
  floodReportPaths: 'mobile src/services/floodReportPaths.ts',
  reportRoadRouting: 'mobile src/services/reportRoadRouting.ts',
};

test('the published map adapters use the same coverage logic, road routing and road ways', () => {
  for (const [name, generatorSource] of Object.entries(contracts)) {
    const canonical = source(path.join(__dirname, '../src/services', name + '.ts'))
      .replace("import { isInBalagtas as isPointInBalagtas } from './balagtasMonitoring';",
        "import { isPointInBalagtas } from './balagtasBoundary';");
    assert.equal(source(path.join(mobile, 'src/services', name + '.ts')), canonical);
    const generated = ts.transpileModule(canonical, { compilerOptions: {
      target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, newLine: ts.NewLineKind.LineFeed,
    } }).outputText;
    assert.equal(source(path.join(web, 'src/data', name + '.js')), '// Generated from ' + generatorSource + '.\n' + generated);
  }
  const mobileRoads = loadAdapter(mobile, 'src/services/roadNetworkData.ts').ROAD_NETWORK;
  assert.deepEqual(loadAdapter(web, 'src/data/roadNetworkData.js').ROAD_NETWORK, mobileRoads);
  assert.deepEqual(loadAdapter(path.join(__dirname, '..'), 'src/services/roadNetworkData.ts').ROAD_NETWORK, mobileRoads);
});

test('the actual Mobile and Web adapters restore a connected three-report line and preserve gaps, points and status filters', () => {
  const { approvedRoadIssue } = loadAdapter(mobile, 'src/services/approvedRoadIssues.ts');
  const { withFloodGroups } = loadAdapter(mobile, 'src/services/floodOverlap.ts');
  const { monitoringRecords } = loadAdapter(web, 'src/data/monitoring.js');
  const { groupOverlappingFloodReports } = loadAdapter(web, 'src/data/floodOverlap.js');
  const { ROAD_NETWORK } = loadAdapter(mobile, 'src/services/roadNetworkData.ts');
  const road = ROAD_NETWORK.find(entry => entry.id === 'way/47677450');
  const points = road.coordinates;
  const extent = (id, from, to, createdAt, extra = {}) => ({
    id, type: 'flood', location: road.name, selectedRoadId: road.id, ...points[from],
    affectedStart: points[from], affectedEnd: points[to],
    status: 'Verified', verification: 'Verified', createdAt, ...extra,
  });
  const reports = [
    extent('saved-route', 0, 3, 100, { path: points.slice(0, 4) }),
    extent('middle', 3, 6, 200, { waterLevel: 'Chest Deep' }),
    extent('newest', 6, 8, 300),
    extent('beyond-gap', 10, 11, 400),
    extent('resolved', 0, 11, 500, { status: 'Resolved' }),
    extent('pin', 12, 12, 600, { affectedStart: undefined, affectedEnd: undefined }),
    extent('pending', 0, 3, 700, { status: 'Pending', verification: 'Pending' }),
  ];
  const original = structuredClone(reports);
  const mobileView = withFloodGroups({
    roads: reports.map(report => approvedRoadIssue(report.id, report, 'Now')).filter(Boolean),
    centers: [], tab: 'roads', currentLocation: null,
  });
  const webView = groupOverlappingFloodReports(monitoringRecords({ reports }));
  const mobileGroups = mobileView.floodGroups.map(group => ({
    ids: group.reports.map(report => report.id), paths: group.paths, severity: group.highestWaterLevel, pin: group.position,
  }));
  const webGroups = webView.filter(record => record.overlapReports).map(group => ({
    ids: group.overlapReports.map(report => report.id.replace('flood:', '')),
    paths: group.coveragePaths, severity: group.highestWaterLevel, pin: group.position,
  }));
  assert.deepEqual(mobileGroups, webGroups);
  assert.equal(mobileGroups.length, 1);
  assert.deepEqual(mobileGroups[0].ids, ['newest', 'middle', 'saved-route']);
  assert.deepEqual(mobileGroups[0].paths, [points.slice(0, 9).reverse().map(point => [point.latitude, point.longitude])]);
  assert.equal(mobileGroups[0].severity, 'Chest Deep');
  assert(mobileView.roads.find(record => record.id === 'beyond-gap')?.segments.length);
  assert(webView.find(record => record.id === 'flood:beyond-gap')?.coveragePaths.length);
  assert.deepEqual(mobileView.roads.find(record => record.id === 'pin')?.segments, []);
  assert.deepEqual(webView.find(record => record.id === 'flood:pin')?.coveragePaths, []);
  assert(!mobileView.roads.some(record => ['pending', 'resolved'].includes(record.id)));
  assert(!webView.some(record => record.id === 'flood:resolved'));
  assert.deepEqual(webView.find(record => record.id === 'flood:pending')?.coveragePaths, []);
  const withoutBridge = reports.map(report => report.id === 'middle' ? { ...report, status: 'Resolved' } : report);
  assert.equal(withFloodGroups({
    roads: withoutBridge.map(report => approvedRoadIssue(report.id, report, 'Now')).filter(Boolean),
    centers: [], tab: 'roads', currentLocation: null,
  }).floodGroups.length, 0);
  assert.equal(groupOverlappingFloodReports(monitoringRecords({ reports: withoutBridge })).filter(record => record.overlapReports).length, 0);
  assert.deepEqual(reports, original);
});
