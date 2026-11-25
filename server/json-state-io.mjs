import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function failure(file, code, cause) {
  const error = new Error(`${code}: ${file}; backup: ${file}.bak${cause ? ` (${cause.message})` : ''}`, { cause });
  error.code = code;
  error.path = file;
  error.backupPath = `${file}.bak`;
  return error;
}

function parse(file, raw, validate) {
  let value;
  try { value = JSON.parse(raw); } catch (error) { throw failure(file, 'JSON_STATE_CORRUPT', error); }
  if (!validate(value)) throw failure(file, 'JSON_STATE_INVALID');
  return value;
}

export function readJsonState(file, { validate, initial, io = fs }) {
  let raw;
  try { raw = io.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return initial();
    throw failure(file, 'JSON_STATE_READ_FAILED', error);
  }
  return parse(file, raw, validate);
}

function atomicReplace(file, bytes, io) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = io.openSync(tmp, 'wx', 0o600);
    io.writeFileSync(fd, bytes, 'utf8');
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = undefined;
    io.renameSync(tmp, file);
    const dir = io.openSync(path.dirname(file), 'r');
    try { io.fsyncSync(dir); } finally { io.closeSync(dir); }
  } finally {
    if (fd !== undefined) io.closeSync(fd);
    try { io.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function writeJsonState(file, value, { validate, io = fs }) {
  if (!validate(value)) throw failure(file, 'JSON_STATE_INVALID');
  let bytes;
  try { bytes = JSON.stringify(value, null, 2); } catch (error) { throw failure(file, 'JSON_STATE_INVALID', error); }
  // Validate serialized form too: JSON serialization may change its structure.
  parse(file, bytes, validate);
  try {
    io.mkdirSync(path.dirname(file), { recursive: true });
    let old;
    try { old = io.readFileSync(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw failure(file, 'JSON_STATE_READ_FAILED', error); }
    if (old !== undefined) {
      parse(file, old, validate);
      atomicReplace(`${file}.bak`, old, io);
    }
    atomicReplace(file, bytes, io);
  } catch (error) {
    if (error.code?.startsWith('JSON_STATE_')) throw error;
    throw failure(file, 'JSON_STATE_WRITE_FAILED', error);
  }
}

// Explicit operator action: retain the bad original before restoring a verified backup.
export function restoreJsonState(file, { validate, io = fs }) {
  const backup = `${file}.bak`;
  let bytes;
  try { bytes = io.readFileSync(backup, 'utf8'); }
  catch (error) { throw failure(file, 'JSON_STATE_BACKUP_READ_FAILED', error); }
  parse(backup, bytes, validate);
  const preserved = `${file}.corrupt.${randomUUID()}`;
  try {
    io.copyFileSync(file, preserved, io.constants.COPYFILE_EXCL);
    const fd = io.openSync(preserved, 'r');
    try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
    atomicReplace(file, bytes, io);
  } catch (error) { throw failure(file, 'JSON_STATE_RESTORE_FAILED', error); }
  return { file, backupPath: backup, preservedPath: preserved };
}
