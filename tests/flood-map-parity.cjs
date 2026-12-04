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

test('vendored flood coverage contract matches the backend source', () => {
  const canonical = source(path.join(__dirname, '../src/services/floodCoverage.ts'));
  assert.equal(source(path.join(mobile, 'src/services/floodCoverage.ts')), canonical);
  const generated = ts.transpileModule(canonical, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, newLine: ts.NewLineKind.LineFeed,
  } }).outputText;
  assert.equal(source(path.join(web, 'src/data/floodCoverage.js')), '// Generated from backend src/services/floodCoverage.ts.\n' + generated);
});

test('actual mobile and web adapters produce identical coverage, ordering and severity for the same verified records', () => {
  const { approvedRoadIssue } = loadAdapter(mobile, 'src/services/approvedRoadIssues.ts');
  const { withFloodGroups } = loadAdapter(mobile, 'src/services/floodOverlap.ts');
  const { monitoringRecords } = loadAdapter(web, 'src/data/monitoring.js');
  const { groupOverlappingFloodReports } = loadAdapter(web, 'src/data/floodOverlap.js');
  const make = (id, start, end, createdAt, waterLevel, extra = {}) => ({ id, type: 'flood', location: 'Tennessee Street',
    latitude: start, longitude: 120.9054, path: [[start, 120.9054], [end, 120.9054]], status: 'Verified', verification: 'Verified', createdAt, waterLevel, ...extra });
  const reports = [make('a', 14.8187, 14.8189, 100, 'Chest Deep'), make('b', 14.819, 14.8188, 200, 'Knee Deep'),
    make('c', 14.8189, 14.8192, 300, 'Waist Deep'), make('far', 14.82, 14.8202, 400, 'Knee Deep'),
    make('old', 14.8187, 14.82, 500, 'Chest Deep', { status: 'Resolved' }),
    make('point', 14.81871, 14.81871, 150, 'Knee Deep', { path: null, longitude: 120.905403 }),
    make('point-2', 14.818701, 14.818701, 220, 'Ankle Deep', { path: null }),
    make('pending', 14.8187, 14.8187, 600, 'Chest Deep', { path: null, status: 'Pending', verification: 'Pending' }),
    make('different-road', 14.81871, 14.81871, 250, 'Waist Deep', { path: null, location: 'Texas Street' })];
  const before = structuredClone(reports);
  const mobileView = withFloodGroups({ roads: reports.map(r => approvedRoadIssue(r.id, r, 'Now')).filter(Boolean), centers: [], tab: 'roads', currentLocation: null });
  const webView = groupOverlappingFloodReports(monitoringRecords({ reports }));
  assert.deepEqual(mobileView.floodGroups.map(group => ({ ids: group.reports.map(r => r.id), paths: group.paths, severity: group.highestWaterLevel, pin: group.position })),
    webView.filter(r => r.overlapReports).map(group => ({ ids: group.overlapReports.map(r => r.id.replace('flood:', '')), paths: group.coveragePaths, severity: group.highestWaterLevel, pin: group.position })));
  assert.deepEqual(mobileView.floodGroups.map(group => group.reports.map(r => r.id)), [['c', 'point-2', 'b', 'point', 'a']]);
  assert(webView.some(item => item.id === 'flood:pending' && !item.overlapReports && !item.coveragePaths.length));
  assert(!mobileView.roads.some(r => r.id === 'old'));
  assert(!webView.some(r => r.id === 'flood:old'));
  const updated = reports.map(report => report.id === 'c' ? { ...report, status: 'Resolved' } : report);
  const remaining = groupOverlappingFloodReports(monitoringRecords({ reports: updated })).find(row => row.id === 'flood:point-2');
  assert.deepEqual(remaining.overlapReports.map(row => row.id), ['flood:point-2', 'flood:b', 'flood:point', 'flood:a']);
  assert.equal(remaining.coveragePaths.length, 1);
  assert.equal(Math.max(...remaining.coveragePaths[0].map(point => point[0])), 14.819);
  assert.deepEqual(reports, before);
});
