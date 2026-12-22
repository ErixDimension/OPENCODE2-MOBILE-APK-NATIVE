'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

function nowIso(){ return new Date().toISOString(); }
async function ensureDir(d){ await fsp.mkdir(d,{recursive:true,mode:0o700}); }
async function readJson(p){ return JSON.parse(await fsp.readFile(p,'utf8')); }
async function writeJsonAtomic(p,obj){
  await ensureDir(path.dirname(p));
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now();
  await fsp.writeFile(tmp, JSON.stringify(obj,null,2)+'\n', {mode:0o600});
  await fsp.rename(tmp,p);
}
function backupPathFor(p){ return p + '.bak-repair-' + Date.now(); }

async function backupFile(p){
  const bak = backupPathFor(p);
  await fsp.copyFile(p, bak);
  return bak;
}

async function repairEntrypointError({ installDir, manifestPath, packageName, expectedCommand, evidence }) {
  // Real mutating action (staging only): fix manifest entrypoint/command when wrong but correct one is provable.
  const before = { manifestPath, exists: fs.existsSync(manifestPath) };
  if (!fs.existsSync(manifestPath)) return { ok:false, errorClass:'ENTRYPOINT_ERROR', action:'repairEntrypoint', reason:'manifest not found', modifiedPaths:[], before, after:null };
  const manifest = await readJson(manifestPath);
  before.command = manifest?.config?.command || null;
  before.entrypoint = manifest?.config?.command?.[1] || null;

  // find correct entrypoint from package metadata
  const pkgDir = path.join(installDir, 'node_modules', ...String(packageName||'').split('/'));
  let pkg=null;
  try { pkg = await readJson(path.join(pkgDir,'package.json')); } catch {}
  let candidate = null;
  if (pkg) {
    if (typeof pkg.bin === 'string') candidate = path.join(pkgDir, pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') { const first = Object.values(pkg.bin)[0]; if (typeof first === 'string') candidate = path.join(pkgDir, first); }
    if (!candidate && typeof pkg.main === 'string') candidate = path.join(pkgDir, pkg.main);
  }
  if (!candidate) {
    // python fallback: run.py
    const runPy = path.join(installDir,'run.py');
    if (fs.existsSync(runPy)) candidate = runPy;
  }
  if (!candidate || !fs.existsSync(candidate)) {
    return { ok:false, errorClass:'ENTRYPOINT_ERROR', action:'repairEntrypoint', reason:'no provable entrypoint candidate', modifiedPaths:[], before, after:null, evidence:{candidate} };
  }

  const oldCmd = Array.isArray(manifest?.config?.command) ? manifest.config.command : [];
  const newCmd = oldCmd.length ? [...oldCmd.slice(0,-1), candidate] : [process.execPath, candidate];
  const same = JSON.stringify(oldCmd) === JSON.stringify(newCmd);
  if (same) {
    return { ok:false, errorClass:'ENTRYPOINT_ERROR', action:'repairEntrypoint', reason:'entrypoint already matches provable candidate; no safe change', modifiedPaths:[], before, after:{command:newCmd}, evidence:{candidate} };
  }

  const bak = await backupFile(manifestPath);
  manifest.config = manifest.config && typeof manifest.config === 'object' ? manifest.config : {};
  manifest.config.command = newCmd;
  manifest.repair = { ...(manifest.repair||{}), lastRepairAt: nowIso(), action:'repairEntrypoint', backup: bak };
  await writeJsonAtomic(manifestPath, manifest);
  const after = { command: newCmd, entrypoint: candidate, backup: bak };
  return { ok:true, errorClass:'ENTRYPOINT_ERROR', action:'repairEntrypoint', reason:'entrypoint corrected from package metadata', modifiedPaths:[manifestPath], backupPaths:[bak], before, after, evidence:{candidate, packageName} };
}

function validateConfigObject(config, schema, basePath='') {
  // JSON schema-lite validator: required/type/enum/default-aware checks, nested object/properties, array/items.
  const errors = [];
  const schemaObj = (schema && typeof schema === 'object') ? schema : {};
  const pathOf = (k) => basePath ? `${basePath}.${k}` : k;
  const required = Array.isArray(schemaObj.required) ? schemaObj.required : [];
  for (const k of required) {
    if (!(config && typeof config === 'object' && !Array.isArray(config) && (k in config))) errors.push(`missing required key: ${pathOf(k)}`);
  }
  const props = (schemaObj.properties && typeof schemaObj.properties === 'object') ? schemaObj.properties : {};
  if (schemaObj.type === 'object' && (typeof config !== 'object' || config === null || Array.isArray(config))) {
    errors.push(`key ${basePath || '<root>'} must be object`);
    return { ok: false, errors };
  }
  for (const [k, def] of Object.entries(props)) {
    if (!(config && typeof config === 'object' && !Array.isArray(config) && (k in config))) continue;
    const v = config[k];
    const p = pathOf(k);
    if (def && typeof def === 'object') {
      if (def.type === 'string' && typeof v !== 'string') errors.push(`key ${p} must be string`);
      if (def.type === 'number' && typeof v !== 'number') errors.push(`key ${p} must be number`);
      if (def.type === 'boolean' && typeof v !== 'boolean') errors.push(`key ${p} must be boolean`);
      if (def.type === 'object' && (typeof v !== 'object' || v===null || Array.isArray(v))) errors.push(`key ${p} must be object`);
      if (def.type === 'array' && !Array.isArray(v)) errors.push(`key ${p} must be array`);
      if (Array.isArray(def.enum) && !def.enum.includes(v)) errors.push(`key ${p} must be one of enum`);
      // nested object
      if (def.type === 'object' && typeof v === 'object' && v !== null && !Array.isArray(v)) {
        const nested = validateConfigObject(v, def, p);
        errors.push(...nested.errors);
      }
      // array items
      if (def.type === 'array' && Array.isArray(v) && def.items && typeof def.items === 'object') {
        v.forEach((item, idx) => {
          const ip = `${p}[${idx}]`;
          const it = def.items;
          if (it.type === 'string' && typeof item !== 'string') errors.push(`key ${ip} must be string`);
          if (it.type === 'number' && typeof item !== 'number') errors.push(`key ${ip} must be number`);
          if (it.type === 'boolean' && typeof item !== 'boolean') errors.push(`key ${ip} must be boolean`);
          if (it.type === 'object' && (typeof item !== 'object' || item===null || Array.isArray(item))) errors.push(`key ${ip} must be object`);
          if (it.type === 'array' && !Array.isArray(item)) errors.push(`key ${ip} must be array`);
          if (Array.isArray(it.enum) && !it.enum.includes(item)) errors.push(`key ${ip} must be one of enum`);
          if (it.type === 'object' && typeof item === 'object' && item !== null && !Array.isArray(item)) {
            const nested = validateConfigObject(item, it, ip);
            errors.push(...nested.errors);
          }
        });
      }
    }
  }
  return { ok: errors.length===0, errors };
}

async function repairConfigError({ configPath, schemaPath, schema: schemaInline, evidence, packageName, packageVersion }) {
  // Real mutating action (staging only): regenerate invalid config based on schema defaults/required structure.
  const before = { configPath, exists: fs.existsSync(configPath) };
  if (!fs.existsSync(configPath)) return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'config not found', modifiedPaths:[], before, after:null };
  let schema = schemaInline || null;
  if (!schema && schemaPath && fs.existsSync(schemaPath)) {
    try { schema = await readJson(schemaPath); } catch (e) { return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'schema unreadable', modifiedPaths:[], before, after:null, error:String(e.message||e) }; }
  }
  if (!schema || typeof schema !== 'object') return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'no verifiable schema', modifiedPaths:[], before, after:null };
  // package identity guard
  if (schema.packageName && packageName && String(schema.packageName) !== String(packageName)) {
    return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'schema package identity mismatch', modifiedPaths:[], before, after:null, evidence:{schemaPackageName:schema.packageName, packageName} };
  }
  if (schema.packageVersion && packageVersion && String(schema.packageVersion) !== String(packageVersion)) {
    return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'schema package version mismatch', modifiedPaths:[], before, after:null, evidence:{schemaPackageVersion:schema.packageVersion, packageVersion} };
  }

  let configRaw;
  try { configRaw = await readJson(configPath); } catch (e) { configRaw = {}; before.parseError = String(e.message||e); }
  before.config = configRaw;

  const validationBefore = validateConfigObject(configRaw, schema);
  if (validationBefore.ok) return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'config already valid; no change', modifiedPaths:[], before:{...before, validation:validationBefore}, after:null };

  const repaired = (configRaw && typeof configRaw === 'object' && !Array.isArray(configRaw)) ? JSON.parse(JSON.stringify(configRaw)) : {};
  const props = (schema.properties && typeof schema.properties==='object') ? schema.properties : {};
  for (const [k,def] of Object.entries(props)) {
    if (!(k in repaired) && def && Object.prototype.hasOwnProperty.call(def,'default')) repaired[k] = def.default;
  }
  // fix invalid-typed values when a safe schema default exists
  for (const [k,def] of Object.entries(props)) {
    if (!(k in repaired) || !def || typeof def !== 'object') continue;
    const v = repaired[k];
    let invalid=false;
    if (def.type === 'string' && typeof v !== 'string') invalid=true;
    if (def.type === 'number' && typeof v !== 'number') invalid=true;
    if (def.type === 'boolean' && typeof v !== 'boolean') invalid=true;
    if (def.type === 'object' && (typeof v !== 'object' || v===null || Array.isArray(v))) invalid=true;
    if (def.type === 'array' && !Array.isArray(v)) invalid=true;
    if (Array.isArray(def.enum) && !def.enum.includes(v)) invalid=true;
    if (invalid) {
      if (Object.prototype.hasOwnProperty.call(def,'default')) repaired[k]=def.default;
      else return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:`cannot safely repair invalid key without schema default: ${k}`, modifiedPaths:[], before:{...before, validation:validationBefore}, after:null };
    }
  }
  // fill missing required keys only when default exists; do NOT invent secrets/unknown values
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const k of required) {
    if (k in repaired) continue;
    const def = props[k] || {};
    if (Object.prototype.hasOwnProperty.call(def,'default')) { repaired[k]=def.default; continue; }
    // cannot safely invent value
    return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:`cannot safely fill required key without schema default: ${k}`, modifiedPaths:[], before:{...before, validation:validationBefore}, after:null };
  }
  const validationAfter = validateConfigObject(repaired, schema);
  if (!validationAfter.ok) return { ok:false, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'repaired config still invalid', modifiedPaths:[], before:{...before, validation:validationBefore}, after:{config:repaired, validation:validationAfter} };

  const bak = await backupFile(configPath);
  await writeJsonAtomic(configPath, repaired);
  return { ok:true, errorClass:'CONFIG_ERROR', action:'repairConfig', reason:'config regenerated from schema', modifiedPaths:[configPath], backupPaths:[bak], before:{...before, validation:validationBefore}, after:{config:repaired, validation:validationAfter, backup:bak}, evidence: evidence||null };
}

module.exports = { repairEntrypointError, repairConfigError, validateConfigObject };
