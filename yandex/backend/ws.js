'use strict';
const crypto = require('node:crypto');

let dbPromise = null;
let driverRef = null;
let sqlRef = null;
let tokenProvider = null;
const rateHits = new Map();

const MAX_ROOMS = 200;
const MAX_PEERS = 600;
const MAX_ROOM_PEERS = 10;
const MAX_MESSAGE_BYTES = 28 * 1024;
const CONNECTION_TTL = 65 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function rowsOf(result) { return Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []; }
function sqlTag(tag, source, ...values) {
  const parts = source.split('?');
  if (parts.length !== values.length + 1) throw new Error('SQL parameter mismatch');
  parts.raw = [...parts];
  return tag(parts, ...values);
}
async function database() {
  if (!dbPromise) {
    dbPromise = (async () => {
      if (!process.env.YDB_CONNECTION_STRING) throw new Error('YDB_CONNECTION_STRING is not configured');
      const [{ Driver }, { query }, { MetadataCredentialsProvider }] = await Promise.all([
        import('@ydbjs/core'), import('@ydbjs/query'), import('@ydbjs/auth/metadata')
      ]);
      tokenProvider = new MetadataCredentialsProvider();
      driverRef = new Driver(process.env.YDB_CONNECTION_STRING, { credentialsProvider: tokenProvider });
      await driverRef.ready();
      sqlRef = query(driverRef);
      await sqlTag(sqlRef, 'CREATE TABLE IF NOT EXISTS ws_connections (gateway_id Utf8, payload Utf8, PRIMARY KEY (gateway_id))');
      await sqlTag(sqlRef, 'CREATE TABLE IF NOT EXISTS ws_rooms (code Utf8, payload Utf8, PRIMARY KEY (code))');
      return { driver: driverRef, sql: sqlRef };
    })().catch(error => { dbPromise = null; throw error; });
  }
  return dbPromise;
}
async function query(source, ...values) {
  const { sql } = await database();
  return sqlTag(sql, source, ...values);
}
async function getConnection(gatewayId) {
  const r = rowsOf(await query('SELECT payload FROM ws_connections WHERE gateway_id = ?', gatewayId));
  if (!r.length) return null;
  try { return JSON.parse(r[0].payload); } catch { return null; }
}
async function putConnection(c) {
  await query('UPSERT INTO ws_connections (gateway_id, payload) VALUES (?, ?)', c.gatewayId, JSON.stringify(c));
}
async function deleteConnection(gatewayId) {
  await query('DELETE FROM ws_connections WHERE gateway_id = ?', gatewayId);
}
async function getConnections() {
  return rowsOf(await query('SELECT payload FROM ws_connections')).map(x => {
    try { return JSON.parse(x.payload); } catch { return null; }
  }).filter(Boolean);
}
async function getRoom(code) {
  const r = rowsOf(await query('SELECT payload FROM ws_rooms WHERE code = ?', code));
  if (!r.length) return null;
  try { return JSON.parse(r[0].payload); } catch { return null; }
}
async function putRoom(room) {
  await query('UPSERT INTO ws_rooms (code, payload) VALUES (?, ?)', room.c, JSON.stringify(room));
}
async function deleteRoom(code) { await query('DELETE FROM ws_rooms WHERE code = ?', code); }
async function getRooms() {
  return rowsOf(await query('SELECT payload FROM ws_rooms')).map(x => {
    try { return JSON.parse(x.payload); } catch { return null; }
  }).filter(Boolean);
}
function cleanName(value, max = 16) {
  const s = String(value == null ? '' : value).replace(/[\u0000-\u001f<>&"'\`]/g, '').trim().slice(0, max);
  return s || 'Игрок';
}
function genCode() {
  let out = '';
  for (let i = 0; i < 4; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return out;
}
function peerList(room) { return room.peers.map(p => ({ id: p.id, name: p.name })); }
function response(statusCode, body, contentType = 'application/json; charset=utf-8') {
  return { statusCode, headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' }, isBase64Encoded: false, body: body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body)) };
}
function getMeta(event) {
  const headers = {};
  for (const [k, v] of Object.entries(event.headers || {})) headers[k.toLowerCase()] = v;
  const ctx = event.requestContext || {};
  const nested = ctx.websocket || ctx.webSocket || ctx.apigateway?.websocket || {};
  return {
    type: String(headers['x-yc-apigateway-websocket-event-type'] || ctx.eventType || ctx.websocketEventType || nested.eventType || '').toUpperCase(),
    gatewayId: String(headers['x-yc-apigateway-websocket-connection-id'] || ctx.connectionId || ctx.websocketConnectionId || nested.connectionId || ''),
  };
}
async function sendToConnection(gatewayId, value) {
  if (!gatewayId) return false;
  const token = await tokenProvider.getToken();
  const url = 'https://apigateway-connections.api.cloud.yandex.net/apigateways/websocket/v1/connections/' + encodeURIComponent(gatewayId) + ':send';
  const result = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: JSON.stringify(value), type: 'TEXT' })
  });
  return result.ok;
}
async function sendPeer(peer, value) {
  try {
    const ok = await sendToConnection(peer.gatewayId, value);
    if (!ok) {
      const current = await getConnection(peer.gatewayId);
      if (current) { await leaveConnection(current); await deleteConnection(peer.gatewayId); }
    }
    return ok;
  } catch (error) {
    console.error('[Case Arena WS send]', error);
    return false;
  }
}
async function broadcast(room, value, exceptId) {
  await Promise.all(room.peers.filter(p => p.id !== exceptId).map(p => sendPeer(p, value)));
}
async function leaveConnection(conn) {
  if (!conn || !conn.room) return;
  const room = await getRoom(conn.room);
  conn.room = null;
  await putConnection(conn);
  if (!room) return;
  room.peers = room.peers.filter(p => p.id !== conn.id);
  if (room.host === conn.id) {
    await Promise.all(room.peers.map(async peer => {
      const other = await getConnection(peer.gatewayId);
      if (other) { other.room = null; await putConnection(other); }
      await sendPeer(peer, { t: 'closed', why: 'host' });
    }));
    await deleteRoom(room.c);
  } else {
    await putRoom(room);
    await broadcast(room, { t: 'gone', id: conn.id });
  }
}
async function pruneExpired() {
  const now = Date.now();
  const all = await getConnections();
  const expired = all.filter(c => !c.lastSeenAt || now - c.lastSeenAt > CONNECTION_TTL);
  for (const c of expired) {
    await leaveConnection(c);
    await deleteConnection(c.gatewayId);
  }
}
async function listRooms() {
  await pruneExpired();
  const rooms = await getRooms();
  const out = [];
  for (const room of rooms) {
    if (room.priv) continue;
    const host = room.peers.find(p => p.id === room.host);
    out.push({ c: room.c, name: room.name, host: host ? host.name : '', n: room.peers.length, max: room.max, meta: room.meta || {} });
  }
  return out.slice(0, 60);
}
async function createRoom(conn, message) {
  if (conn.room) await leaveConnection(conn);
  const rooms = await getRooms();
  if (rooms.length >= MAX_ROOMS || (await getConnections()).length > MAX_PEERS) return response(200, { t: 'err', m: 'busy' });
  let code = null;
  for (let i = 0; i < 40; i++) {
    const candidate = genCode();
    if (!(await getRoom(candidate))) { code = candidate; break; }
  }
  if (!code) return response(200, { t: 'err', m: 'busy' });
  conn.name = cleanName(message.name);
  const max = Math.max(2, Math.min(MAX_ROOM_PEERS, (message.max | 0) || MAX_ROOM_PEERS));
  const room = {
    c: code, name: cleanName(message.rname || (conn.name + ': комната'), 28),
    host: conn.id, peers: [{ id: conn.id, name: conn.name, gatewayId: conn.gatewayId }],
    max, priv: !!message.priv, meta: { st: 'lobby' }, created: Date.now()
  };
  conn.room = code; conn.lastSeenAt = Date.now();
  await putRoom(room); await putConnection(conn);
  return response(200, { t: 'joined', c: code, me: conn.id, host: conn.id, max, peers: peerList(room) });
}
async function joinRoom(conn, message) {
  await pruneExpired();
  const code = String(message.c || '').toUpperCase().trim();
  const room = await getRoom(code);
  if (!room) return response(200, { t: 'err', m: 'no_room' });
  if (room.peers.length >= room.max) return response(200, { t: 'err', m: 'full' });
  if (conn.room === code) return response(200, { t: 'joined', c: code, me: conn.id, host: room.host, max: room.max, peers: peerList(room) });
  if (conn.room) await leaveConnection(conn);
  conn.name = cleanName(message.name);
  conn.room = code; conn.lastSeenAt = Date.now();
  room.peers.push({ id: conn.id, name: conn.name, gatewayId: conn.gatewayId });
  await putRoom(room); await putConnection(conn);
  await broadcast(room, { t: 'peer', id: conn.id, name: conn.name }, conn.id);
  return response(200, { t: 'joined', c: code, me: conn.id, host: room.host, max: room.max, peers: peerList(room) });
}
async function handleMessage(conn, message) {
  const now = Date.now();
  let rate = rateHits.get(conn.gatewayId);
  if (!rate || now - rate.start > 1000) { rate = { start: now, count: 0 }; rateHits.set(conn.gatewayId, rate); }
  if (++rate.count > 400) return response(200, '');
  if (rateHits.size > 1000) for (const [key, value] of rateHits) if (now - value.start > 60000) rateHits.delete(key);

  switch (message.t) {
    case 'hello':
      await putConnection(conn);
      return response(200, { t: 'hi', id: conn.id });
    case 'ping':
      return response(200, { t: 'pong', ts: message.ts });
    case 'name':
      conn.name = cleanName(message.name);
      if (conn.room) {
        const room = await getRoom(conn.room);
        if (room) { room.peers = room.peers.map(p => p.id === conn.id ? { ...p, name: conn.name } : p); await putRoom(room); }
      }
      await putConnection(conn);
      return response(200, '');
    case 'list':
      return response(200, { t: 'rooms', rooms: await listRooms() });
    case 'create':
      return await createRoom(conn, message);
    case 'join':
      return await joinRoom(conn, message);
    case 'leave':
      await leaveConnection(conn);
      return response(200, '');
    case 'meta': {
      const room = conn.room ? await getRoom(conn.room) : null;
      if (room && room.host === conn.id && message.meta && typeof message.meta === 'object') {
        const meta = {};
        for (const key of ['map', 'mode', 'st', 'diff', 'to', 'bots', 'per']) {
          if (message.meta[key] !== undefined) meta[key] = String(message.meta[key]).slice(0, 24);
        }
        room.meta = Object.assign(room.meta || {}, meta);
        await putRoom(room);
      }
      await putConnection(conn);
      return response(200, '');
    }
    case 'to': {
      const room = conn.room ? await getRoom(conn.room) : null;
      if (!room || message.d === undefined) { await putConnection(conn); return response(200, ''); }
      const payload = { t: 'm', f: conn.id, d: message.d };
      let recipients;
      if (message.to === '*') recipients = room.peers.filter(p => p.id !== conn.id);
      else {
        const target = message.to === 'host' ? room.host : Number.parseInt(message.to, 10);
        recipients = room.peers.filter(p => p.id === target && p.id !== conn.id);
      }
      await putConnection(conn);
      await Promise.all(recipients.map(p => sendPeer(p, payload)));
      return response(200, '');
    }
    default:
      await putConnection(conn);
      return response(200, '');
  }
}
exports.handler = async function handler(event) {
  try {
    const meta = getMeta(event || {});
    if (!meta.gatewayId) return response(400, { error: 'Missing WebSocket connection id.' });
    if (meta.type === 'CONNECT') {
      await database();
      await pruneExpired();
      const all = await getConnections();
      if (all.length >= MAX_PEERS) return response(429, { error: 'Server is full.' });
      let id = crypto.randomInt(100000, 2000000000);
      while (all.some(c => c.id === id)) id = crypto.randomInt(100000, 2000000000);
      const conn = { id, gatewayId: meta.gatewayId, name: 'Игрок', room: null, createdAt: Date.now(), lastSeenAt: Date.now(), rateStart: 0, rateCount: 0 };
      await putConnection(conn);
      return response(200, '');
    }
    const conn = await getConnection(meta.gatewayId);
    if (meta.type === 'DISCONNECT') {
      if (conn) { await leaveConnection(conn); await deleteConnection(meta.gatewayId); }
      rateHits.delete(meta.gatewayId);
      return response(200, '');
    }
    if (!conn) return response(410, { error: 'Connection expired.' });
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    if (Buffer.byteLength(String(raw), 'utf8') > MAX_MESSAGE_BYTES) return response(413, { error: 'Message too large.' });
    let message;
    try { message = typeof raw === 'object' ? raw : JSON.parse(String(raw)); }
    catch { return response(400, { error: 'Invalid JSON message.' }); }
    if (!message || typeof message !== 'object') return response(400, { error: 'Invalid message.' });
    return await handleMessage(conn, message);
  } catch (error) {
    console.error('[Case Arena Yandex WS]', error);
    return response(500, { error: 'WebSocket relay error.' });
  }
};
