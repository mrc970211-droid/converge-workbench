import http from 'node:http';
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {readFileSync, writeFileSync, existsSync, renameSync, rmSync} from 'node:fs';
import {proxiedFetch} from './network.mjs';
import {redactText} from './tool-security.mjs';
import {setTimeout as delay} from 'node:timers/promises';

export const museTools = new Set(['read_file', 'write_file', 'publish_chat_file']);
const taskPattern = /^\/v1\/muse\/tasks(?:\/([a-z0-9_-]{8,80})(?:\/files\/([a-f0-9-]{36}))?)?$/;
const tokenPattern = /^[a-f0-9]{64}$/;
const maxFile = 8 * 1024 * 1024;
const maxResult = Math.ceil(maxFile / 3) * 4 + 128 * 1024;

function json(res, status, payload) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(payload));
}

function problem(status, message) {
  return Object.assign(new Error(message), {status});
}

function authorized(req, token) {
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function body(req, limit = 32768) {
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw problem(413, '请求体超过上限。');
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw problem(400, '请求体须为有效 JSON。'); }
}

function listen(port, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      json(res, error.status || 500, {error: error.status ? error.message : 'Muse 接口执行失败。'});
    });
  });
  server.requestTimeout = 30000;
  server.listen(port, '127.0.0.1');
  return server;
}

function validPort(port) {
  return Number.isInteger(port) && port >= 0 && port <= 65535;
}

function validateConfig(config) {
  if (!Number.isSafeInteger(config.thread) || config.thread < 1 ||
      !validPort(config.port) || !tokenPattern.test(config.localToken)) {
    throw Error('Muse 本机配置无效，请检查 thread、port 和 localToken。');
  }
  if (config.relayUrl) {
    const url = new URL(config.relayUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        !tokenPattern.test(config.workerToken)) throw Error('Muse 中转须使用 HTTPS 和独立的 workerToken。');
  }
  return config;
}

function operation(method, route) {
  const match = typeof route === 'string' && taskPattern.exec(route);
  if (!match || (match[1] ? method !== 'GET' : method !== 'POST')) {
    throw problem(404, '未找到 Muse 接口。');
  }
  return match;
}

function taskInput(input) {
  const id = input?.request_id;
  const objective = typeof input?.objective === 'string' ? input.objective.trim() : '';
  if (typeof id !== 'string' || !/^[a-z0-9_-]{8,80}$/.test(id) || !objective || objective.length > 8000) {
    throw problem(400, '请提供稳定的 request_id 和 1 至 8,000 字的 objective。');
  }
  return {id, objective};
}

export function guardMuseTool(context, scope, name, args) {
  if (!museTools.has(name)) throw Error('Muse 任务不具备此工具权限。');
  if (args.project_id != null && args.project_id !== scope) throw Error('Muse 任务只可访问已授权项目。');
  if (name === 'read_file') return;
  const file = name === 'write_file' ? args.path : args.file_path;
  const pieces = typeof file === 'string' ? file.replaceAll('\\', '/').split('/') : [];
  if (pieces[0] !== 'muse-output' || pieces[1] !== context.id || pieces.length < 3 ||
      pieces.slice(2).some(piece => !piece || piece === '.' || piece === '..' || piece.includes(':') ||
        piece.endsWith('.') || piece.endsWith(' '))) {
    throw Error('Muse 任务只可写入和交付自己的 muse-output 目录。');
  }
}

export function startMuseWorkbench({store, config, enqueue, onQueued, onError = console.error}) {
  validateConfig(config);
  const {db} = store;
  db.exec('CREATE TABLE IF NOT EXISTS muse_tasks(thread INTEGER NOT NULL, request TEXT NOT NULL, hash TEXT NOT NULL, reply INTEGER NOT NULL, PRIMARY KEY(thread, request))');
  const find = db.prepare('SELECT hash,reply FROM muse_tasks WHERE thread=? AND request=?');
  const save = db.prepare('INSERT INTO muse_tasks VALUES(?,?,?,?)');
  const attachments = db.prepare('SELECT id,name,size FROM chat_files WHERE thread=? AND message=? ORDER BY rowid');
  const abort = new AbortController();
  const server = listen(config.port, async (req, res) => {
    if (!authorized(req, config.localToken)) return json(res, 401, {error: 'Muse 授权无效。'});
    const [, id, file] = operation(req.method, req.url);
    const thread = store.thread(config.thread);
    if (thread.archived || thread.direct_agent || thread.bot_peer_a || store.project(thread.project).archived) {
      throw problem(409, 'Muse 绑定的项目群聊不可用。');
    }
    if (!id) {
      const input = taskInput(await body(req));
      const hash = createHash('sha256').update(input.objective).digest('hex');
      const current = find.get(thread.id, input.id);
      if (current && current.hash !== hash) throw problem(409, '相同 request_id 已用于另一项任务。');
      if (!current) {
        const total = db.prepare("SELECT count(*) AS n FROM muse_tasks t JOIN messages m ON t.reply=m.id WHERE t.thread=? AND m.status IN ('queued','running')").get(thread.id).n;
        if (total >= 8) throw problem(429, 'Muse 任务队列已满。');
        // The idempotency record and the existing chat queue must commit together.
        db.exec('SAVEPOINT muse_submission');
        let messages;
        try {
          messages = enqueue(thread, input);
          save.run(thread.id, input.id, hash, messages[1].id);
          store.audit.log({actorId: 'muse', actorName: 'Muse', projectId: thread.project, threadId: thread.id,
            messageId: messages[0].id, toolName: 'muse_submit_task', permissionLevel: 1,
            args: {request_id: input.id}, status: 'ok', resultSummary: 'Muse 已提交任务。'});
          db.exec('RELEASE muse_submission');
        } catch (error) {
          db.exec('ROLLBACK TO muse_submission; RELEASE muse_submission');
          throw error;
        }
        onQueued(thread, messages);
      }
      return json(res, 202, {id: input.id, status_url: '/v1/muse/tasks/' + input.id});
    }
    const row = find.get(thread.id, id);
    const reply = row && store.message(thread.id, row.reply);
    if (!reply) throw problem(404, '没有这项 Muse 任务。');
    if (file) {
      const item = attachments.all(thread.id, reply.id).find(entry => entry.id === file);
      if (!item) throw problem(404, '没有这项任务的交付文件。');
      if (item.size > maxFile) throw problem(413, 'Muse 单文件交付上限为 8 MiB。');
      const bounded = {headers: {}};
      return store.files.serve(thread.id, item.id, bounded, res) ||
        json(res, 404, {error: '交付文件不可用。'});
    }
    return json(res, 200, {id, state: reply.status, result: redactText(reply.content || '').slice(0, 24000),
      ...(reply.error ? {error: redactText(reply.error).slice(0, 1000)} : {}),
      files: attachments.all(thread.id, reply.id).map(item => ({...item,
        url: '/v1/muse/tasks/' + id + '/files/' + item.id}))});
  });
  server.on('error', error => onError('Muse 本机接口无法启动 · ' + error.code));
  server.once('listening', () => {
    if (config.relayUrl) void relayWorker(config, server.address().port, abort.signal, onError);
  });
  return {close() { abort.abort(); server.close(); }};
}

export function startMuseRelay({port, clientToken, workerToken}) {
  if (!validPort(port) || !tokenPattern.test(clientToken || '') || !tokenPattern.test(workerToken || '') ||
      clientToken === workerToken) throw Error('中转需要两个不同的 64 位十六进制令牌。');
  const pending = new Map();
  return listen(port, async (req, res) => {
    if (req.url === '/bridge/next' || req.url === '/bridge/result') {
      if (req.method !== 'POST' || !authorized(req, workerToken)) return json(res, 401, {error: '中转授权无效。'});
      if (req.url === '/bridge/next') {
        const entry = [...pending.values()].find(item => !item.claimed);
        if (!entry) return json(res, 200, {job: null});
        entry.claimed = true;
        return json(res, 200, {job: entry.job});
      }
      const result = await body(req, maxResult);
      const entry = pending.get(result?.id);
      if (!entry?.claimed) return json(res, 404, {error: '请求已结束。'});
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599 ||
          typeof result.payload !== 'string' || result.payload.length > maxResult) {
        throw problem(400, '中转结果无效。');
      }
      pending.delete(result.id);
      clearTimeout(entry.timer);
      const bytes = Buffer.from(result.payload, 'base64');
      entry.res.writeHead(result.status, {
        'Content-Type': result.file ? 'application/octet-stream' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(result.file ? {'Content-Disposition': 'attachment'} : {})
      });
      entry.res.end(bytes);
      return json(res, 200, {ok: true});
    }
    if (!authorized(req, clientToken)) return json(res, 401, {error: 'Muse 授权无效。'});
    operation(req.method, req.url);
    const input = req.method === 'POST' ? taskInput(await body(req)) : undefined;
    if (pending.size >= 24) return json(res, 429, {error: '中转繁忙，请稍后重试。'});
    const id = randomUUID();
    const job = {id, method: req.method, route: req.url,
      ...(input ? {input: {request_id: input.id, objective: input.objective}} : {})};
    const timer = setTimeout(() => {
      pending.delete(id);
      json(res, 504, {error: '工作台尚未响应。重试提交时沿用原 request_id。'});
    }, 18000);
    pending.set(id, {job, timer, res, claimed: false});
    res.once('close', () => {clearTimeout(timer); pending.delete(id);});
  });
}

async function relayWorker(config, port, signal, onError) {
  const request = (route, data) => proxiedFetch(new URL(route, config.relayUrl), {
    method: 'POST', headers: {'Authorization': 'Bearer ' + config.workerToken, 'Content-Type': 'application/json'},
    body: JSON.stringify(data), redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
  });
  let reported = false;
  while (!signal.aborted) {
    try {
      const next = await request('/bridge/next', {});
      if (!next.ok) throw Error('中转返回 HTTP ' + next.status);
      const {job} = await next.json();
      reported = false;
      if (!job) {
        await delay(1000, undefined, {signal});
        continue;
      }
      const [, , file] = operation(job.method, job.route);
      const reply = await fetch('http://127.0.0.1:' + port + job.route, {
        method: job.method, headers: {'Authorization': 'Bearer ' + config.localToken, 'Content-Type': 'application/json'},
        body: job.input ? JSON.stringify(job.input) : undefined, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(7000)])
      });
      const payload = Buffer.from(await reply.arrayBuffer()).toString('base64');
      const ack = await request('/bridge/result', {id: job.id, status: reply.status, file: !!file && reply.ok, payload});
      await ack.arrayBuffer();
      if (!ack.ok && ack.status !== 404) throw Error('中转回传失败，HTTP ' + ack.status);
    } catch (error) {
      if (signal.aborted) break;
      if (!reported) onError('Muse 中转暂不可用 · ' + (error.cause?.code || error.message));
      reported = true;
      await delay(3000, undefined, {signal}).catch(() => {});
    }
  }
}

export function loadMuseConfig(file) {
  return existsSync(file) ? validateConfig(JSON.parse(readFileSync(file, 'utf8'))) : null;
}

export function setMuseRelayUrl(file, relayUrl) {
  const previous = loadMuseConfig(file);
  if (!previous) throw Error('请先初始化本机配置。');
  const updated = validateConfig({...previous, relayUrl});
  const temporary = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(updated, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  try { renameSync(temporary, file); }
  finally { rmSync(temporary, {force: true}); }
}

export function initializeMuseConfig(file, thread, port, relayUrl) {
  const key = () => randomBytes(32).toString('hex');
  const config = validateConfig({thread, port, relayUrl, localToken: key(), workerToken: key(), clientToken: key()});
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n', {flag: 'wx', mode: 0o600});
}

