const assert = require('node:assert/strict');
const fs = require('node:fs');
const {runInNewContext} = require('node:vm');
const {webcrypto} = require('node:crypto');
const {test} = require('node:test');
const Device = runInNewContext(fs.readFileSync('src/device.js','utf8')+'\nDeviceState',
  {crypto:webcrypto,Notice:class{}, console:{warn(){}}});
const id = require('./manifest.json').id;
const html = id==='vault-html-browser';
const field = html?'scrollPositions':'savedFiles';
const defaults = html?{}:{edgeMargin:28,wrapAround:true};
const pos = y => html?{y,ratio:y/100,vw:400}:{mode:'source',cursor:{line:y,ch:0},scrollLine:y};
const value = x => html?x.y:x.cursor.line;
const legacy = (path,y,at) => JSON.stringify({[field]:{[path]:{...pos(y),at}},...defaults});
function setup(files, cache={}) {
  const io = {
    list:async()=>({files:Object.keys(files)}),stat:async()=>({mtime:100}),
    read:async p=>files[p],exists:async p=>p in files,
    write:async(p,b)=>{files[p]=b}
  };
  const app={loadLocalStorage:k=>cache[k],saveLocalStorage:(k,v)=>cache[k]=JSON.parse(JSON.stringify(v)),vault:{adapter:io}};
  return new Device({app,manifest:{id,dir:'plugin'}},field,defaults);
}
test('legacy, offline edits, conflicts and restart',async()=>{
  const base={'plugin/data.json':legacy('a',12,80),
    'plugin/data.sync-conflict-20260101-121212-ABC1234.json':legacy('a',5,90),
    'plugin/data.sync-conflict-20260101-131313-DEF1234.json':legacy('b',8,70)};
  const left={...base},right={...base},cache={};
  const a=setup(left,cache),b=setup(right);
  await Promise.all([a.sync(true),b.sync(true)]);
  assert.notEqual(a.output,b.output);
  assert.equal(value(a.files.a),5);
  assert.equal(value(a.files.b),8);
  a.edit('f:a',pos(2));
  b.edit('f:b',pos(3));
  if(!html){a.edit('s:edgeMargin',36);b.edit('s:wrapAround',false);b.edit('last','note.md')}
  await Promise.all([a.sync(true),b.sync(true)]);
  left[b.output]=right[b.output];right[a.output]=left[a.output];
  const snapshot={...left};
  await Promise.all([a.sync(true),b.sync(true)]);
  assert.deepEqual(left,snapshot);
  assert.deepEqual(right,snapshot);
  const c=setup(left,cache);
  assert.equal(c.output,a.output);
  await c.sync(true);
  for(const state of [a,b,c]){
    assert.equal(value(state.files.a),2);assert.equal(value(state.files.b),3);
    if(!html){assert.equal(state.settings.edgeMargin,36);assert.equal(state.settings.wrapAround,false);assert.equal(state.last,'note.md')}
  }
  const copy=b.output.replace('.json','.sync-conflict-20261218-002911-ABCDEF1.json');
  left[copy]=JSON.stringify({id:b.device,version:1,rows:[['f:a',Date.now()+5000,pos(1)]]});
  await c.sync(true);
  assert.equal(value(c.files.a),1);
  c.edit('f:a',pos(0));await c.sync(true);
  assert.equal(value(c.files.a),0);
  for(const k of Object.keys(base))assert.equal(left[k],base[k]);
  assert.equal(left[b.output],snapshot[b.output]);
});
test('serialized saves, unreadable own file and recovery from local cache',async()=>{
  const files={},cache={},a=setup(files,cache);
  a.edit('f:page',pos(1));const first=a.sync(true);
  a.edit('f:page',pos(2));await Promise.all([first,a.sync(true)]);
  assert.equal(value(JSON.parse(files[a.output]).rows[0][2]),2);
  files[a.output]='{';
  a.edit('f:page',pos(3));await a.sync(true);
  assert.equal(files[a.output],'{');
  const b=setup(files,cache);assert.equal(value(b.files.page),3);
  delete files[a.output];await b.sync(true);
  assert.equal(value(JSON.parse(files[b.output]).rows[0][2]),3);
});
test('both orders resolve ties identically without dropping long histories',async()=>{
  const files={'plugin/data.json':legacy('a',2,5),'plugin/data.sync-conflict-x.json':legacy('a',7,5)};
  const a=setup(files),b=setup(Object.fromEntries(Object.entries(files).reverse()));
  await Promise.all([a.sync(),b.sync()]);
  assert.equal(value(a.files.a),value(b.files.a));
  for(let i=0;i<310;i++)a.edit('f:p'+i,pos(i));
  await a.sync(true);
  assert.equal(Object.keys(a.files).length,311);
});

test('navigation island defaults on, follows synced settings and cleans up once', async () => {
  const Plugin = runInNewContext(fs.readFileSync('main.js', 'utf8') + '\nMobileSwitchPlugin', {
    module: {}, crypto: webcrypto, window: {clearTimeout},
    require: () => ({Plugin: class {}, PluginSettingTab: class {}})
  });
  const files = {'plugin/data.json': legacy('note', 12, 80)};
  let installed = 0, removed = 0;
  const start = async (cache, phone) => {
    const plugin = new Plugin();
    plugin.app = setup(files, cache).app;
    plugin.manifest = {id, dir:'plugin'};
    plugin.installNavbarIsland = () => {
      installed++;
      return () => { removed++; };
    };
    await plugin.loadSettings();
    plugin.islandReady = phone;
    plugin.syncNavbarIsland();
    return plugin;
  };
  const cache = {};
  const phone = await start(cache, true);
  assert.equal(phone.settings.navbarIsland, true);
  assert.equal(phone.settings.showBaseInMenu, false);
  phone.settings.showBaseInMenu = true;
  await phone.syncFromDisk();
  assert.equal(installed, 1);
  phone.settings.navbarIsland = false;
  phone.syncNavbarIsland();
  await phone.saveSettings();
  assert.equal(removed, 1);
  const restarted = await start(cache, true);
  assert.equal(restarted.settings.navbarIsland, false);
  assert.equal(restarted.settings.showBaseInMenu, true);
  restarted.settings.showBaseInMenu = false;
  await restarted.saveSettings();
  assert.equal((await start(cache, false)).settings.showBaseInMenu, false);
  assert.equal(installed, 1);
  const desktop = await start({}, false);
  assert.equal(desktop.settings.navbarIsland, false);
  desktop.settings.navbarIsland = true;
  await desktop.saveSettings();
  assert.equal(installed, 1);
  await restarted.syncFromDisk();
  assert.equal(installed, 2);
  assert.equal(value(restarted.savedFiles.note), 12);
  restarted.islandReady = false;
  restarted.syncNavbarIsland();
  await restarted.flushSavedState();
  assert.equal(removed, 2);
  assert.equal(installed, 2);
});

test('Android native mode yields only the gesture bars and restores the host on unload', () => {
  const element = (...names) => {
    const set = new Set(names);
    return {isConnected:true, offsetWidth:320, querySelector:() => ({}),
      classList:{contains:k=>set.has(k),toggle:(k,on)=>on?set.add(k):set.delete(k)}};
  };
  const document = {body:element('has-native-chrome')};
  const Plugin = runInNewContext(fs.readFileSync('main.js','utf8')+'\nMobileSwitchPlugin', {
    module:{}, document, require:()=>({Plugin:class{},PluginSettingTab:class{},Platform:{isAndroidApp:true}})
  });
  const bar = element(), toolbar = element(), header = element();
  const model = {hidden:false,fab:{options:[{id:"bases:new-file",title:"База"}]}};
  const native = {
    requestPost(){}, getAndroidToolbar:()=>model, getAndroidHeader:()=>model,
    getAndroidEditingToolbar:()=>model, getAndroidTabSwitcherToolbar:()=>model
  };
  const swipe = {begin:()=>true};
  const original = {...native}, originalBegin = swipe.begin;
  const plugin = new Plugin();
  plugin.app = {
    nativeChrome:native, mobileNavbar:{containerEl:bar,tabSwipe:swipe},
    mobileToolbar:{wrapperEl:toolbar,isVisible:true,keyboardHeight:299,slideWithKeyboard:()=>"original"},
    workspace:{activeLeaf:{view:{containerEl:header}}}
  };
  const restore = plugin.installMobileBars();
  bar.querySelector = () => null;
  assert.equal(native.getAndroidToolbar(),model);
  const items = ["Заметка", "Холст", "База", "Capture"].map(textContent => ({titleEl:{textContent}}));
  const nav = {createNewMenu:() => ({items:items.slice()})};
  plugin.settings = {showBaseInMenu:false};
  assert.deepEqual(plugin.createIslandMenu(nav).items,[items[0],items[1],items[3]]);
  plugin.settings.showBaseInMenu = true;
  assert.deepEqual(plugin.createIslandMenu(nav).items,items);
  plugin.settings.showBaseInMenu = false;
  assert.deepEqual(plugin.createIslandMenu({createNewMenu:()=>({items:[items[1]]})}).items,[items[1]]);
  bar.querySelector = () => ({});
  assert.equal(native.getAndroidToolbar().hidden,true);
  assert.equal(model.hidden,false);
  assert.equal(swipe.begin(),false);
  assert.equal(native.getAndroidEditingToolbar(),null);
  assert.equal(native.getAndroidTabSwitcherToolbar(),model);
  assert.equal(native.getAndroidHeader(),model);
  header.classList.toggle('mobile-switch-bars-hidden',true);
  assert.equal(native.getAndroidHeader(),null);
  const editor = plugin.app.mobileToolbar;
  assert.equal(editor.slideWithKeyboard(toolbar,299),undefined);
  assert.equal(editor.slideWithKeyboard(bar,299),"original");
  assert.equal(toolbar.classList.contains("mobile-switch-soft-keyboard"),true);
  editor.keyboardHeight = 0;
  assert.equal(native.getAndroidEditingToolbar(),null);
  assert.equal(toolbar.classList.contains("mobile-switch-soft-keyboard"),true);
  editor.isMultiWindowMode = true;
  native.getAndroidEditingToolbar();
  assert.equal(toolbar.classList.contains("mobile-switch-soft-keyboard"),false);
  toolbar.isConnected = false;
  model.waiting = true;
  assert.equal(native.getAndroidEditingToolbar(),null);
  delete model.waiting;
  assert.equal(native.getAndroidEditingToolbar(),model);
  document.body.classList.toggle('has-native-chrome',false);
  assert.equal(native.getAndroidToolbar(),model);
  assert.equal(swipe.begin(),true);
  restore();
  assert.deepEqual(native,original);
  assert.equal(editor.slideWithKeyboard(toolbar,299),"original");
  assert.equal(swipe.begin,originalBegin);
  assert.equal(bar.classList.contains('mobile-switch-web-nav'),false);
  assert.equal(toolbar.classList.contains('mobile-switch-web-editor'),false);
});

test('iPhone island uses only note controls and restores native handlers', () => {
  const element = (...names) => {
    const set = new Set(names);
    return {isConnected:true,offsetWidth:320,querySelector:()=>({}),
      classList:{contains:k=>set.has(k),toggle:(k,on)=>on?set.add(k):set.delete(k)}};
  };
  const document = {body:element('has-native-chrome')};
  const Platform = {isIosApp:true, isPhone:true};
  const Plugin = runInNewContext(fs.readFileSync('main.js','utf8')+'\nMobileSwitchPlugin', {
    module:{}, document, require:()=>({Plugin:class{},PluginSettingTab:class{},Platform})
  });
  const bar=element(),toolbar=element();
  const note={id:'navbar',hidden:false,interactive:true,swipesTabs:true};
  const native={getNavbar:()=>note,getToolbar:()=>({hidden:false}),requestPost(){}};
  const original={...native},editor={wrapperEl:toolbar,isVisible:true,slideWithKeyboard:()=>true};
  const plugin=new Plugin();
  plugin.app={nativeChrome:native,mobileNavbar:{containerEl:bar},mobileToolbar:editor};
  const restore=plugin.installMobileBars();
  assert.equal(native.getNavbar().hidden,true);
  assert.equal(native.getNavbar('right'),note);
  assert.equal(native.getNavbar(null,true),note);
  assert.equal(note.hidden,false);
  assert.equal(native.getToolbar().hidden,true);
  assert.equal(toolbar.classList.contains('mobile-switch-web-editor'),true);
  assert.equal(toolbar.classList.contains('mobile-switch-soft-keyboard'),false);
  assert.equal(native.getToolbar(true).hidden,false);
  assert.equal(toolbar.classList.contains('mobile-switch-web-editor'),false);
  const base={iconEl:{querySelector:s=>s==='svg.lucide-table'}};
  const nav={createNewMenu:()=>({items:[{},base,{}]})};
  plugin.settings={showBaseInMenu:false};
  assert.equal(plugin.createIslandMenu(nav).items.includes(base),false);
  plugin.settings.showBaseInMenu=true;
  assert.equal(plugin.createIslandMenu(nav).items.includes(base),true);
  document.body.classList.toggle('has-native-bar',true);
  assert.equal(native.getNavbar(),note);
  assert.equal(editor.slideWithKeyboard(toolbar),true);
  restore();
  assert.deepEqual(native,original);
  Platform.isTablet=true;
  plugin.installMobileBars()();
  assert.deepEqual(native,original);
});
