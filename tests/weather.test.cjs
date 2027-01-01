const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const html = readFileSync(join(__dirname, '..', 'kma_weekly_weather-1.html'), 'utf8');
const script = new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);

function storage(initial = {}) {
  const values = { ...initial };
  return Object.defineProperties(values, {
    getItem: { value: key => values[key] ?? null },
    setItem: { value: (key, value) => { values[key] = String(value); } },
    removeItem: { value: key => { delete values[key]; } },
  });
}

function boot({ hash = '', saved = {} } = {}) {
  function createElement() {
    return {
      innerHTML: '', textContent: '', className: '', value: '', checked: false, hidden: false, style: {},
      addEventListener(event, handler) { this[event] = handler; },
      setAttribute() {}, append() {}, appendChild() {}, querySelectorAll: () => [],
    };
  }
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, createElement());
    return elements.get(id);
  };
  const localStorage = storage({ wx_locs: '[]', ...saved });
  const sessionStorage = storage();
  let now = Date.UTC(2026, 11, 31, 3);
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  let fetch = () => { throw Error('Unexpected network request in test'); };
  const context = vm.createContext({
    document: { getElementById: element, createElement, head: createElement(), documentElement: createElement(), addEventListener() {} },
    window: {}, navigator: {}, confirm: () => true,
    location: { hash, pathname: '/weather', search: '' }, history: { replaceState() {} },
    localStorage, sessionStorage, AbortController, AbortSignal, Date: FixedDate, console,
    fetch: (...args) => fetch(...args),
    setTimeout: (fn, ms) => ms < 1000 ? setTimeout(fn, 0) : 0,
    clearTimeout,
  });
  script.runInContext(context);
  return {
    run: source => vm.runInContext(source, context), element, localStorage, sessionStorage,
    advance: ms => { now += ms; },
    fetchWith: impl => { fetch = impl; },
    context,
  };
}

function response(items) {
  return { ok: true, status: 200, text: async () => JSON.stringify({ response: { header: { resultCode: '00' }, body: { items } } }) };
}

const first = { id: 'first', name: '첫째', lat: 37.49, lon: 127.02 };
const second = { id: 'second', name: '둘째', lat: 35.16, lon: 129.16 };

test('region sharing gives same-tick entries distinct IDs and deletes only the selected region', () => {
  const shared = [first, second].map(({ name, lat, lon }) => ({ name, lat, lon }));
  const app = boot({ hash: '#locs=' + encodeURIComponent(JSON.stringify(shared)) });
  assert.equal(app.run('new Set(locations.map(l=>l.id)).size'), 2);
  app.run('delLoc(locations[0].id)');
  assert.equal(app.run('locations.length'), 1);
  assert.equal(app.run('locations[0].name'), second.name);

  const migrated = boot({ saved: { wx_locs: JSON.stringify([first, { ...second, id: first.id }]) } });
  assert.equal(migrated.run('locations[0].id'), first.id);
  assert.notEqual(migrated.run('locations[1].id'), first.id);
});

test('empty, expired and disabled official warnings do not revive old alerts', async () => {
  const app = boot();
  const toggle = app.element('useWarnApi');
  toggle.checked = true;
  app.fetchWith(async () => response([{ t6: '공식 특보 예시' }]));
  await app.run("loadOfficialWarning('sample',true)");
  assert.equal(app.run('currentOfficialWarning().t6'), '공식 특보 예시');

  app.fetchWith(async () => response([]));
  await app.run("loadOfficialWarning('sample',true)");
  assert.match(app.element('warnStatus').textContent, /특보 없음/);
  assert.equal(app.run('currentOfficialWarning()'), null);

  app.fetchWith(async () => response([{ t6: '공식 특보 예시' }]));
  await app.run("loadOfficialWarning('sample',true)");
  app.advance(5 * 60 * 1000 + 1);
  assert.equal(app.run('currentOfficialWarning()'), null);

  let finish;
  app.fetchWith(() => new Promise(resolve => { finish = resolve; }));
  const pending = app.run("loadOfficialWarning('sample',true)");
  toggle.checked = false;
  toggle.change();
  finish(response([{ t6: '늦게 도착한 특보' }]));
  await pending;
  assert.equal(app.run('currentOfficialWarning()'), null);
  assert.equal(app.element('warnStatus').hidden, true);
});

test('mid-term temperatures and land forecasts use their own issue dates', () => {
  const app = boot({ saved: { wx_locs: JSON.stringify([first]) } });
  app.run(`render(locations[0], {}, {
    landDate: '20261231', taDate: '20261230',
    land: { wf3Am: '맑음' },
    ta: { taMax3: 99, taMin4: -2, taMax4: 23 }
  })`);
  assert.match(app.element('forecast').innerHTML, /맑음<small>.*?class="lo">-2°.*?class="hi">23°/);
  assert.doesNotMatch(app.element('forecast').innerHTML, /99°/);
});

test('a late request cannot overwrite the edited region under the same ID', async () => {
  const app = boot({ saved: { wx_locs: JSON.stringify([first]) } });
  app.element('key').value = 'sample';
  app.run(`
    let releaseOld;
    shortForecast = loc => loc === locations[0] && loc.lat === ${first.lat}
      ? new Promise(r => { releaseOld = r; }) : Promise.resolve({ newRegion: true });
    nowcast = async () => ({});
    ultraForecast = async () => ({});
    midForecast = async () => ({});
    airQuality = async () => ({});
    dustForecast = async () => [];
  `);
  const old = app.run('loadOne(locations[0],true)');
  const edited = app.run(`
    locations[0] = {...locations[0],lat:${second.lat},lon:${second.lon}};
    pruneLocationCache();
    loadOne(locations[0],true)
  `);
  assert.notEqual(old, edited);
  assert.equal(await edited, 'ok');
  app.run('releaseOld({ stale: true })');
  assert.equal(await old, 'skipped');
  assert.equal(app.run("getCache('first').short.newRegion"), true);
  assert.equal(app.run("getCache('first').short.stale"), undefined);
});

test('keys and transient GPS data are not written to persistent storage by default', async () => {
  const app = boot({
    saved: {
      wx_key: 'sample', wx_sig: 'legacy-duplicate', wx_cache: '{"__gps__":{"gpsLat":37}}',
      'wx_r|obsolete': '{"t":1,"v":[]}',
    },
  });
  assert.equal(app.element('key').value, 'sample');
  assert.equal(app.localStorage.wx_key, undefined);
  assert.equal(app.localStorage.wx_sig, undefined);
  assert.equal(app.localStorage.wx_credentials, undefined);
  assert.equal(JSON.parse(app.sessionStorage.wx_credentials).key, 'sample');
  assert.equal(app.run("Object.hasOwn(currentCfg(),'key')"), false);

  app.fetchWith(async () => response([{ T1H: 10 }]));
  await app.run(`
    gpsLocObj={id:'__gps__',name:'GPS',lat:37.4012,lon:127.0123};
    putCache('__gps__',{now:{T1H:10}});
    locationApi(gpsLocObj,'https://example.invalid/getVilageFcst?serviceKey=sample&nx=34')
  `);
  assert.equal(app.run("getCache('__gps__').now.T1H"), 10);
  assert.equal(Object.hasOwn(JSON.parse(app.localStorage.wx_cache), '__gps__'), false);
  assert.equal(Object.keys(app.localStorage).some(key => key.startsWith('wx_r')), false);
});

test('refresh-all reports skipped regions instead of success when credentials are absent', async () => {
  const app = boot({ saved: { wx_locs: JSON.stringify([first, second]) } });
  await app.element('refreshAll').onclick();
  assert.match(app.element('status').textContent, /성공 0 · 일부 0 · 실패 0 · 건너뜀 2/);
});

test('successful response entries are bounded and pruned after their TTL', async () => {
  const app = boot();
  app.fetchWith(async () => response([1]));
  await app.run(`(async()=>{
    for(let i=0;i<REQ_MEM_LIMIT+5;i++)await api('https://example.invalid/'+i,1000,false);
  })()`);
  assert.equal(app.run('REQ_MEM.size'), 120);
  app.advance(1001);
  app.run('pruneRequests()');
  assert.equal(app.run('REQ_MEM.size'), 0);
});
