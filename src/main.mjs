import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_PATH = path.join(ROOT, 'config.json')
const DATA_DIR = path.join(ROOT, 'data')
const LOG_DIR = path.join(ROOT, 'logs')
const SUMMARY_DIR = path.join(ROOT, 'summaries')
const TIME_ZONE = 'Asia/Shanghai'
const ROLE_LABEL = { owner: '群主', admin: '管理员' }
const CQ_LABEL = {
  face: '[表情]',
  mface: '[表情]',
  image: '[图片]',
  record: '[语音]',
  video: '[视频]',
  file: '[文件]',
  reply: '[回复] ',
  forward: '[合并转发]',
  json: '[卡片]',
  xml: '[卡片]',
  poke: '[戳一戳]',
  dice: '[骰子]',
  rps: '[猜拳]',
  share: '[链接]',
  music: '[音乐]',
  location: '[位置]',
  contact: '[名片]',
}

const DEFAULTS = {
  onebot: { url: 'ws://127.0.0.1:3001', token: '' },
  ownerQQ: '',
  groups: [],
  excludeGroups: [],
  ignoreUsers: ['2854196310'],
  batch: { minMessages: 400, maxMessages: 600, intervalMinutes: 45, checkSeconds: 60 },
  highlight: { roles: ['owner', 'admin'], keywords: [], atAll: true, atMe: true },
  llm: {
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    apiKeyEnv: 'SUMMARY_API_KEY',
    model: '',
    temperature: 0.3,
    maxTokens: 2000,
    timeoutSeconds: 120,
    extraHeaders: {},
  },
  push: { maxCharsPerMessage: 1500, delayMs: 3000, importantLines: 10, saveMarkdown: true, image: true, savePng: true },
  render: { command: 'rsvg-convert', width: 1080, font: 'WenQuanYi Micro Hei, Noto Sans CJK SC, sans-serif' },
  storage: { retentionDays: 30, maxCharsPerLine: 200 },
}

const SYSTEM_PROMPT = [
  '你是群聊记录整理助手。阅读给出的 QQ 群聊天记录，提炼真正有信息量的内容，让没空看群的人一眼知道群里发生了什么、得出了什么结论。',
  '只输出一个 JSON 对象，不要输出任何其他文字，也不要用代码块包裹。格式：',
  '{"headline":"一句话概括这段时间群里最主要的事，30 字以内","highlights":["群主、管理员或带 ★ 的消息里的实际通知、决定、公告，或群里形成的重要结论，每条一句"],"topics":[{"title":"话题名，12 字以内","points":["具体的观点、结论、数据、推荐、问答，每条一句，写清是谁说的"],"people":["主要参与者昵称"]}],"todos":["提到的活动安排、截止时间、需要大家做的事"]}',
  '要求：',
  '1. 写具体内容，不写空话。错误示范：“成员讨论了几个模型的优劣”。正确示范：“Tibo 认为 A 模型长上下文更便宜；ASTRAL 已改回 6.1 版本”。',
  '2. 话题按重要程度排序，最多 6 个，每个话题 2 到 5 条要点。',
  '3. 入群欢迎等模板化的重复消息、广告、闲聊、表情、刷屏一律略过，不要写进任何部分。',
  '4. 只依据记录内容，不编造、不推测，不评价任何成员。某一部分没有内容就给空数组 []。',
  '5. 总字数控制在 700 字以内。',
].join('\n')

for (const dir of [DATA_DIR, LOG_DIR, SUMMARY_DIR]) mkdirSync(dir, { recursive: true })

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

function stamp(ms = Date.now()) {
  const p = Object.fromEntries(timeFormat.formatToParts(new Date(ms)).map(part => [part.type, part.value]))
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    md: `${p.month}-${p.day}`,
    hm: `${p.hour}:${p.minute}`,
    hms: `${p.hour}:${p.minute}:${p.second}`,
  }
}

function log(level, ...args) {
  const now = stamp()
  const text = args
    .map(arg => (arg instanceof Error ? arg.stack || arg.message : typeof arg === 'string' ? arg : JSON.stringify(arg)))
    .join(' ')
  const line = `[${now.date} ${now.hms}] [${level}] ${text}`
  console.log(line)
  try {
    appendFileSync(path.join(LOG_DIR, `${now.date}.log`), line + '\n')
  } catch {}
}

function clip(text, max) {
  const value = String(text ?? '')
  return value.length > max ? value.slice(0, max) + '…' : value
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function merge(base, override) {
  const out = { ...base }
  for (const [key, value] of Object.entries(override ?? {})) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? merge(base[key], value) : value
  }
  return out
}

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    console.error(`找不到配置文件：${CONFIG_PATH}\n请先把 config.example.json 复制为 config.json 并填写。`)
    process.exit(1)
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    console.error(`config.json 格式错误：${error.message}`)
    process.exit(1)
  }
  const config = merge(DEFAULTS, raw)
  config.ownerQQ = String(config.ownerQQ ?? '').trim()
  config.groups = (config.groups ?? []).map(String)
  config.excludeGroups = (config.excludeGroups ?? []).map(String)
  config.ignoreUsers = (config.ignoreUsers ?? []).map(String)
  config.highlight.keywords = (config.highlight.keywords ?? []).map(k => String(k).toLowerCase()).filter(Boolean)
  const problems = []
  if (!process.argv.includes('--test-llm') && !/^\d{5,12}$/.test(config.ownerQQ)) problems.push('ownerQQ 需要填主号的 QQ 号')
  const url = config.llm.endpoint || config.llm.baseUrl
  if (!/^https?:\/\//.test(url) || /你的/.test(url)) problems.push('llm.baseUrl（或 llm.endpoint）需要填总结接口地址')
  const models = (Array.isArray(config.llm.model) ? config.llm.model : [config.llm.model])
    .map(model => String(model ?? '').trim())
    .filter(Boolean)
  if (!models.length || models.some(model => /填/.test(model))) {
    problems.push('llm.model 需要填模型名（可以是一个，也可以是按优先级排列的列表）')
  }
  config.llm.models = models
  if (!(config.batch.minMessages >= 1 && config.batch.maxMessages >= config.batch.minMessages)) {
    problems.push('batch.maxMessages 不能小于 batch.minMessages')
  }
  if (problems.length) {
    console.error('config.json 还需要修改：\n- ' + problems.join('\n- '))
    process.exit(1)
  }
  return config
}

const cfg = loadConfig()
const OWNER = cfg.ownerQQ

const db = new DatabaseSync(path.join(DATA_DIR, 'messages.db'))
db.exec(`
  pragma journal_mode = wal;
  pragma synchronous = normal;
  create table if not exists messages (
    id integer primary key autoincrement,
    message_id text,
    group_id text not null,
    user_id text,
    sender_name text,
    role text,
    time integer not null,
    content text not null,
    important integer not null default 0,
    batch_id integer
  );
  create index if not exists idx_messages_pending on messages (group_id, batch_id, id);
  create unique index if not exists idx_messages_uid on messages (group_id, message_id) where message_id is not null;
  create table if not exists batches (
    id integer primary key autoincrement,
    group_id text not null,
    first_id integer,
    last_id integer,
    count integer,
    important_count integer,
    start_time integer,
    end_time integer,
    summary text,
    created_at integer,
    pushed integer not null default 0
  );
  create table if not exists state (key text primary key, value text);
  create table if not exists group_names (group_id text primary key, name text, updated_at integer);
`)
try {
  db.exec('alter table batches add column digest text')
} catch {}

const sql = {
  insertMessage: db.prepare(
    'insert or ignore into messages (message_id, group_id, user_id, sender_name, role, time, content, important) values (?, ?, ?, ?, ?, ?, ?, ?)',
  ),
  pendingCounts: db.prepare(
    'select group_id, count(*) as n from messages where batch_id is null group by group_id order by n desc',
  ),
  pendingRows: db.prepare('select * from messages where group_id = ? and batch_id is null order by id limit ?'),
  insertBatch: db.prepare(
    'insert into batches (group_id, first_id, last_id, count, important_count, start_time, end_time, summary, digest, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ),
  assignBatch: db.prepare(
    'update messages set batch_id = ? where group_id = ? and batch_id is null and id between ? and ?',
  ),
  getBatch: db.prepare('select * from batches where id = ?'),
  unpushed: db.prepare('select * from batches where pushed = 0 order by id'),
  markPushed: db.prepare('update batches set pushed = 1 where id = ?'),
  importantRows: db.prepare('select * from messages where batch_id = ? and important = 1 order by id limit ?'),
  getState: db.prepare('select value from state where key = ?'),
  setState: db.prepare(
    'insert into state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
  ),
  getGroup: db.prepare('select * from group_names where group_id = ?'),
  upsertGroup: db.prepare(
    'insert into group_names (group_id, name, updated_at) values (?, ?, ?) on conflict(group_id) do update set name = excluded.name, updated_at = excluded.updated_at',
  ),
  cleanupMessages: db.prepare('delete from messages where batch_id is not null and time < ?'),
  cleanupBatches: db.prepare('delete from batches where pushed = 1 and created_at < ?'),
  dropUserPending: db.prepare('delete from messages where batch_id is null and user_id = ?'),
}

function getState(key) {
  return sql.getState.get(key)?.value ?? null
}

function setState(key, value) {
  sql.setState.run(key, String(value))
}

class OneBotClient {
  constructor({ url, token }, handlers) {
    this.url = url
    this.token = token
    this.handlers = handlers
    this.ws = null
    this.pending = new Map()
    this.seq = 0
    this.retry = 0
    this.reconnectTimer = null
    this.selfId = ''
    this.closed = false
  }

  get ready() {
    return this.ws?.readyState === WebSocket.OPEN
  }

  connect() {
    this.reconnectTimer = null
    const target = new URL(this.url)
    if (this.token) target.searchParams.set('access_token', this.token)
    let ws
    try {
      ws = new WebSocket(target)
    } catch (error) {
      log('ERROR', 'WebSocket 创建失败', error)
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.addEventListener('open', () => {
      this.retry = 0
      log('INFO', `已连接 OneBot：${this.url}`)
      this.handlers.onOpen?.()
    })
    ws.addEventListener('message', event => {
      this.onRaw(event.data).catch(error => log('ERROR', '处理 OneBot 数据失败', error))
    })
    ws.addEventListener('close', event => {
      if (this.ws === ws) this.ws = null
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error('OneBot 连接已断开'))
      }
      this.pending.clear()
      if (!this.closed) log('WARN', `OneBot 连接断开（code=${event.code}），稍后重连`)
      this.scheduleReconnect()
    })
    ws.addEventListener('error', () => {})
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return
    const delay = Math.min(60000, 2000 * 2 ** this.retry)
    this.retry += 1
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }

  async onRaw(data) {
    let text
    if (typeof data === 'string') text = data
    else if (data instanceof Blob) text = Buffer.from(await data.arrayBuffer()).toString('utf8')
    else text = Buffer.from(data).toString('utf8')
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (message.echo !== undefined && this.pending.has(String(message.echo))) {
      const entry = this.pending.get(String(message.echo))
      this.pending.delete(String(message.echo))
      clearTimeout(entry.timer)
      if (message.status === 'ok' || message.retcode === 0) entry.resolve(message.data)
      else entry.reject(new Error(`${message.wording || message.message || '调用失败'}（retcode=${message.retcode}）`))
      return
    }
    if (message.post_type) {
      if (message.self_id) this.selfId = String(message.self_id)
      await this.handlers.onEvent(message)
    }
  }

  call(action, params = {}, timeoutMs = 20000) {
    if (!this.ready) return Promise.reject(new Error('OneBot 未连接'))
    const echo = `qs-${++this.seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new Error(`${action} 超时`))
      }, timeoutMs)
      this.pending.set(echo, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ action, params, echo }))
    })
  }

  close() {
    this.closed = true
    clearTimeout(this.reconnectTimer)
    this.ws?.close()
  }
}

function cardPrompt(raw) {
  try {
    const card = typeof raw === 'string' ? JSON.parse(raw) : raw
    const prompt = card?.prompt || card?.meta?.detail_1?.desc || ''
    return prompt ? ` ${prompt}` : ''
  } catch {
    return ''
  }
}

function segmentText(segment) {
  const data = segment?.data ?? {}
  switch (segment?.type) {
    case 'text':
      return String(data.text ?? '')
    case 'at':
      return String(data.qq) === 'all' ? '@全体成员 ' : `@${data.name || data.qq} `
    case 'mface':
      return data.summary ? `[${String(data.summary).replace(/^\[|\]$/g, '')}]` : '[表情]'
    case 'file':
      return `[文件 ${data.name || data.file || ''}]`
    case 'json':
      return `[卡片${cardPrompt(data.data)}]`
    case 'markdown':
      return String(data.content ?? '[Markdown]')
    case 'share':
      return `[链接 ${data.title || data.url || ''}]`
    default:
      return segment?.type ? CQ_LABEL[segment.type] ?? `[${segment.type}]` : ''
  }
}

function cqToText(raw) {
  return String(raw)
    .replace(/\[CQ:at,qq=all[^\]]*\]/g, '@全体成员 ')
    .replace(/\[CQ:at,qq=(\d+)(?:,name=([^,\]]*))?[^\]]*\]/g, (_, qq, name) => `@${name || qq} `)
    .replace(/\[CQ:(\w+)[^\]]*\]/g, (_, type) => CQ_LABEL[type] ?? `[${type}]`)
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&')
}

function messageToText(message, rawMessage) {
  if (Array.isArray(message)) return message.map(segmentText).join('')
  if (typeof message === 'string') return cqToText(message)
  return rawMessage ? cqToText(rawMessage) : ''
}

function mentionsSelf(message) {
  if (!bot.selfId) return false
  if (Array.isArray(message)) return message.some(seg => seg?.type === 'at' && String(seg.data?.qq) === bot.selfId)
  return typeof message === 'string' && message.includes(`[CQ:at,qq=${bot.selfId}`)
}

function isImportant(role, content, message) {
  const rule = cfg.highlight
  if (rule.roles.includes(role)) return true
  if (rule.atAll && content.includes('@全体成员')) return true
  if (rule.atMe && mentionsSelf(message)) return true
  const lower = content.toLowerCase()
  return rule.keywords.some(keyword => lower.includes(keyword))
}

function groupAllowed(groupId) {
  if (cfg.excludeGroups.includes(groupId)) return false
  return cfg.groups.length === 0 || cfg.groups.includes(groupId)
}

function groupLabel(groupId) {
  return sql.getGroup.get(groupId)?.name || groupId
}

const nameInflight = new Set()

function rememberGroupName(groupId, eventName) {
  const row = sql.getGroup.get(groupId)
  if (eventName) {
    if (row?.name !== eventName) sql.upsertGroup.run(groupId, String(eventName), Date.now())
    return
  }
  if (row && Date.now() - row.updated_at < 86400000) return
  if (nameInflight.has(groupId) || !bot.ready) return
  nameInflight.add(groupId)
  bot
    .call('get_group_info', { group_id: Number(groupId) })
    .then(info => {
      if (info?.group_name) sql.upsertGroup.run(groupId, String(info.group_name), Date.now())
    })
    .catch(error => log('WARN', `获取群名失败 ${groupId}：${error.message}`))
    .finally(() => nameInflight.delete(groupId))
}

function storeGroupMessage(event) {
  const groupId = String(event.group_id)
  if (!groupAllowed(groupId)) return
  if (bot.selfId && String(event.user_id) === bot.selfId) return
  if (cfg.ignoreUsers.includes(String(event.user_id))) return
  const content = messageToText(event.message, event.raw_message).trim()
  if (!content) return
  const sender = event.sender ?? {}
  const role = String(sender.role || 'member')
  const name = String(sender.card || sender.nickname || event.user_id)
  sql.insertMessage.run(
    event.message_id != null ? String(event.message_id) : null,
    groupId,
    String(event.user_id),
    name,
    role,
    event.time ? event.time * 1000 : Date.now(),
    clip(content, 4000),
    isImportant(role, content, event.message) ? 1 : 0,
  )
  rememberGroupName(groupId, event.group_name)
}

function llmEndpoint() {
  return cfg.llm.endpoint || cfg.llm.baseUrl.replace(/\/+$/, '') + '/chat/completions'
}

let lastModelUsed = ''

async function requestModel(model, messages, headers) {
  const response = await fetch(llmEndpoint(), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages,
      temperature: cfg.llm.temperature,
      max_tokens: cfg.llm.maxTokens,
      stream: false,
    }),
    signal: AbortSignal.timeout(cfg.llm.timeoutSeconds * 1000),
  })
  const body = await response.text()
  if (!response.ok) {
    const error = new Error(`总结接口返回 HTTP ${response.status}：${clip(body, 300)}`)
    error.fatal = response.status === 401 || response.status === 403
    throw error
  }
  let data
  try {
    data = JSON.parse(body)
  } catch {
    throw new Error(`总结接口返回的不是 JSON：${clip(body, 300)}`)
  }
  if (data?.error) throw new Error(`总结接口返回错误：${clip(JSON.stringify(data.error), 300)}`)
  const content = data?.choices?.[0]?.message?.content
  const text = Array.isArray(content) ? content.map(part => part?.text ?? '').join('') : String(content ?? '')
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\*\*/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .trim()
  if (!cleaned) throw new Error(`总结接口没有返回内容：${clip(body, 300)}`)
  return { text: cleaned, model: data?.model || model }
}

async function chat(messages) {
  const key = cfg.llm.apiKey || process.env[cfg.llm.apiKeyEnv] || ''
  const headers = { 'content-type': 'application/json', ...cfg.llm.extraHeaders }
  if (key) headers.authorization = `Bearer ${key}`
  const failures = []
  for (const model of cfg.llm.models) {
    try {
      const result = await requestModel(model, messages, headers)
      lastModelUsed = result.model
      return result.text
    } catch (error) {
      failures.push(`${model}：${error.message}`)
      if (error.fatal) break
      if (cfg.llm.models.length > 1) log('WARN', `模型 ${model} 调用失败，换下一个：${error.message}`)
    }
  }
  throw new Error(`没有可用的模型：\n- ${failures.join('\n- ')}`)
}

function roleSuffix(role) {
  return ROLE_LABEL[role] ? `（${ROLE_LABEL[role]}）` : ''
}

function rangeText(start, end) {
  const a = stamp(start)
  const b = stamp(end)
  return a.md === b.md ? `${a.md} ${a.hm} ~ ${b.hm}` : `${a.md} ${a.hm} ~ ${b.md} ${b.hm}`
}

async function summarize(groupId, rows) {
  const lines = rows.map(row => {
    const body = clip(String(row.content).replace(/\s+/g, ' '), cfg.storage.maxCharsPerLine)
    return `[${stamp(row.time).hm}] ${row.important ? '★' : ''}${row.sender_name}${roleSuffix(row.role)}：${body}`
  })
  const prompt = [
    `群名：${groupLabel(groupId)}`,
    `时间：${rangeText(rows[0].time, rows.at(-1).time)}`,
    `消息数：${rows.length}`,
    '',
    ...lines,
  ].join('\n')
  const reply = await chat([
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: prompt },
  ])
  const digest = parseDigest(reply)
  if (!digest) {
    log('WARN', `模型 ${lastModelUsed} 没有按 JSON 返回，改发原文`)
    return { text: reply, digest: null }
  }
  digest.model = lastModelUsed
  return { text: digestToText(digest), digest }
}

function listOf(value) {
  return (Array.isArray(value) ? value : [])
    .map(item => (item && typeof item === 'object' ? Object.values(item).join('：') : String(item ?? '')).trim())
    .filter(Boolean)
}

function parseDigest(raw) {
  const text = String(raw ?? '').replace(/```(?:json)?/gi, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let data
  try {
    data = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  const topics = (Array.isArray(data?.topics) ? data.topics : [])
    .map(topic => ({
      title: String(topic?.title ?? '').trim(),
      points: listOf(topic?.points),
      people: listOf(topic?.people),
    }))
    .filter(topic => topic.title || topic.points.length)
  const digest = {
    headline: String(data?.headline ?? '').trim(),
    highlights: listOf(data?.highlights),
    topics,
    todos: listOf(data?.todos),
  }
  if (!digest.headline && !digest.highlights.length && !topics.length) return null
  return digest
}

function digestToText(digest) {
  const out = []
  if (digest.headline) out.push(`【一句话】${digest.headline}`, '')
  out.push('【重点】', ...(digest.highlights.length ? digest.highlights.map(item => `· ${item}`) : ['无']))
  if (digest.topics.length) {
    out.push('', '【话题】')
    digest.topics.forEach((topic, index) => {
      out.push(`${index + 1}. ${topic.title}${topic.people.length ? `（${topic.people.join('、')}）` : ''}`)
      for (const point of topic.points) out.push(`   · ${point}`)
    })
  }
  if (digest.todos.length) out.push('', '【时间点/待办】', ...digest.todos.map(item => `· ${item}`))
  return out.join('\n')
}

const ACCENTS = ['#4C6EF5', '#12B886', '#F08C00', '#E8590C', '#AE3EC9', '#1098AD']

function charWidth(ch) {
  return /[\u0020-\u007e]/.test(ch) ? 0.56 : 1
}

function wrapText(text, size, maxWidth) {
  const lines = []
  let line = ''
  let width = 0
  for (const ch of String(text)) {
    const w = charWidth(ch) * size
    if (line && width + w > maxWidth) {
      lines.push(line.trimEnd())
      line = ''
      width = 0
      if (ch === ' ') continue
    }
    line += ch
    width += w
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

function escapeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function renderDigestSvg(batch, digest) {
  const W = cfg.render.width
  const P = 48
  const inner = W - P * 2
  const body = []
  let y = P
  const lines = (list, x, top, size, color, weight = 400) => {
    const lh = Math.round(size * 1.5)
    list.forEach((line, i) => {
      body.push(`<text x="${x}" y="${top + i * lh + Math.round(size * 1.12)}" font-size="${size}" font-weight="${weight}" fill="${color}">${escapeXml(line)}</text>`)
    })
    return list.length * lh
  }
  const bullets = (items, x, top, width, size, color, dot) => {
    let h = 0
    for (const item of items) {
      body.push(`<circle cx="${x + Math.round(size * 0.3)}" cy="${top + h + Math.round(size * 0.75)}" r="${Math.round(size * 0.17)}" fill="${dot}"/>`)
      h += lines(wrapText(item, size, width - size), x + size, top + h, size, color) + Math.round(size * 0.3)
    }
    return h
  }
  const card = (x, width, fill, stroke, draw) => {
    const pad = 28
    const at = body.length
    const top = y
    const h = draw(top + pad) + pad * 2
    body.splice(at, 0, `<rect x="${x}" y="${top}" width="${width}" height="${h}" rx="22" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="2"` : ''}/>`)
    y += h
    return top
  }

  y += lines(wrapText(`${groupLabel(batch.group_id)} · 群聊速览`, 44, inner), P, y, 44, '#1F2430', 700)
  y += lines([`#${batch.id}　${rangeText(batch.start_time, batch.end_time)}　${batch.count} 条消息`], P, y, 26, '#6B7280') + 20
  if (digest.headline) {
    card(P, inner, '#1F2430', '', top => lines(wrapText(digest.headline, 32, inner - 56), P + 28, top, 32, '#FFFFFF', 700))
    y += 28
  }
  if (digest.highlights.length) {
    card(P, inner, '#FFF8E1', '#FFE08A', top => {
      const h = lines(['★ 重点'], P + 28, top, 30, '#B26A00', 700) + 10
      return h + bullets(digest.highlights, P + 28, top + h, inner - 56, 28, '#3D3320', '#F59F00')
    })
    y += 28
  }
  if (digest.topics.length) {
    y += lines(['话题脉络'], P, y, 30, '#1F2430', 700) + 12
    const trunkX = P + 16
    const cardX = P + 52
    const cardW = W - P - cardX
    const nodes = []
    digest.topics.forEach((topic, index) => {
      const color = ACCENTS[index % ACCENTS.length]
      const top = card(cardX, cardW, '#FFFFFF', '#E3E7EF', t => {
        let h = lines(wrapText(`${index + 1}. ${topic.title}`, 32, cardW - 56), cardX + 28, t, 32, color, 700)
        if (topic.people.length) h += lines(wrapText(`参与：${topic.people.join('、')}`, 24, cardW - 56), cardX + 28, t + h, 24, '#8A90A0')
        h += 10
        return h + bullets(topic.points, cardX + 28, t + h, cardW - 56, 28, '#2B2F3A', color)
      })
      nodes.push({ cy: top + 52, color })
      y += 24
    })
    const first = nodes[0].cy
    const last = nodes.at(-1).cy
    if (last > first) body.push(`<line x1="${trunkX}" y1="${first}" x2="${trunkX}" y2="${last}" stroke="#C9D0DC" stroke-width="4"/>`)
    for (const node of nodes) {
      body.push(`<line x1="${trunkX}" y1="${node.cy}" x2="${cardX}" y2="${node.cy}" stroke="${node.color}" stroke-width="4"/>`)
      body.push(`<circle cx="${trunkX}" cy="${node.cy}" r="11" fill="${node.color}" stroke="#F4F6FA" stroke-width="4"/>`)
    }
    y += 4
  }
  if (digest.todos.length) {
    card(P, inner, '#E6FCF5', '#96F2D7', top => {
      const h = lines(['时间点 / 待办'], P + 28, top, 30, '#087F5B', 700) + 10
      return h + bullets(digest.todos, P + 28, top + h, inner - 56, 28, '#16352B', '#12B886')
    })
    y += 28
  }
  const now = stamp()
  y += lines([`由 ${digest.model || '模型'} 整理 · ${now.date} ${now.hm}`], P, y, 22, '#9AA1AD')
  const H = y + P
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${escapeXml(cfg.render.font)}"><rect width="${W}" height="${H}" fill="#F4F6FA"/>${body.join('')}</svg>`
}

function svgToPng(svg) {
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.render.command, ['-f', 'png'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    const err = []
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    child.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error(`${cfg.render.command} 退出码 ${code}：${clip(Buffer.concat(err).toString(), 200)}`))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(svg)
  })
}

async function renderToFile(batch, digest, name) {
  try {
    const png = await svgToPng(renderDigestSvg(batch, digest))
    const file = path.join(SUMMARY_DIR, name)
    writeFileSync(file, png)
    console.log(`图片：${file}（${Math.round(png.length / 1024)} KB）`)
  } catch (error) {
    console.log(`图片渲染失败：${error.message}`)
  }
}

function importantLines(batch) {
  if (!(cfg.push.importantLines > 0) || !batch.important_count) return []
  const rows = sql.importantRows.all(batch.id, cfg.push.importantLines)
  const lines = rows.map(
    row => `[${stamp(row.time).hm}] ${row.sender_name}${roleSuffix(row.role)}：${clip(String(row.content).replace(/\s+/g, ' '), 120)}`,
  )
  if (batch.important_count > rows.length) lines.push(`……另有 ${batch.important_count - rows.length} 条`)
  return lines
}

function formatPush(batch) {
  const parts = [
    `【${groupLabel(batch.group_id)}】群聊总结 #${batch.id}`,
    `${rangeText(batch.start_time, batch.end_time)} · ${batch.count} 条，重点 ${batch.important_count} 条`,
    '',
    batch.summary,
  ]
  const lines = importantLines(batch)
  if (lines.length) parts.push('', '—— 重点原文 ——', ...lines)
  return parts.join('\n')
}

function saveMarkdown(batch) {
  if (!cfg.push.saveMarkdown) return
  const lines = importantLines(batch)
  const text = [
    `## ${groupLabel(batch.group_id)}（${batch.group_id}）#${batch.id}`,
    '',
    `${rangeText(batch.start_time, batch.end_time)} · ${batch.count} 条，重点 ${batch.important_count} 条`,
    '',
    batch.summary,
    '',
    ...(lines.length ? ['重点原文：', '', ...lines.map(line => `- ${line}`), ''] : []),
    '',
  ].join('\n')
  appendFileSync(path.join(SUMMARY_DIR, `${stamp(batch.created_at).date}.md`), text)
}

function splitText(text, max) {
  const chunks = []
  let current = ''
  for (const line of text.split('\n')) {
    let rest = line
    while (rest.length > max) {
      if (current) {
        chunks.push(current)
        current = ''
      }
      chunks.push(rest.slice(0, max))
      rest = rest.slice(max)
    }
    const next = current ? `${current}\n${rest}` : rest
    if (next.length > max) {
      chunks.push(current)
      current = rest
    } else {
      current = next
    }
  }
  if (current.trim()) chunks.push(current)
  return chunks
}

async function sendToOwner(text) {
  for (const part of splitText(text, cfg.push.maxCharsPerMessage)) {
    await bot.call('send_private_msg', { user_id: Number(OWNER), message: [{ type: 'text', data: { text: part } }] })
    await sleep(cfg.push.delayMs)
  }
}

async function sendDigestImage(batch) {
  const key = `imageSent:${batch.id}`
  if (getState(key)) return
  try {
    const png = await svgToPng(renderDigestSvg(batch, JSON.parse(batch.digest)))
    if (cfg.push.savePng) writeFileSync(path.join(SUMMARY_DIR, `${stamp(batch.created_at).date}-${batch.id}.png`), png)
    await bot.call(
      'send_private_msg',
      { user_id: Number(OWNER), message: [{ type: 'image', data: { file: `base64://${png.toString('base64')}` } }] },
      60000,
    )
    setState(key, 1)
    await sleep(cfg.push.delayMs)
  } catch (error) {
    log('WARN', `总结图片 #${batch.id} 发送失败，先只发文字：${error.message}`)
  }
}

let flushing = false

async function flushUnpushed() {
  if (flushing || !bot.ready) return
  flushing = true
  try {
    for (const batch of sql.unpushed.all()) {
      if (cfg.push.image && batch.digest) await sendDigestImage(batch)
      await sendToOwner(formatPush(batch))
      sql.markPushed.run(batch.id)
      log('INFO', `已推送总结 #${batch.id}（${groupLabel(batch.group_id)}，${batch.count} 条）`)
    }
  } catch (error) {
    log('WARN', `推送失败，稍后重试：${error.message}`)
  } finally {
    flushing = false
  }
}

function createBatch(groupId, rows, summary, digest) {
  const importantCount = rows.filter(row => row.important).length
  db.exec('begin')
  try {
    const result = sql.insertBatch.run(
      groupId,
      rows[0].id,
      rows.at(-1).id,
      rows.length,
      importantCount,
      rows[0].time,
      rows.at(-1).time,
      summary,
      digest ? JSON.stringify(digest) : null,
      Date.now(),
    )
    const batchId = Number(result.lastInsertRowid)
    sql.assignBatch.run(batchId, groupId, rows[0].id, rows.at(-1).id)
    db.exec('commit')
    return sql.getBatch.get(batchId)
  } catch (error) {
    db.exec('rollback')
    throw error
  }
}

let busy = false
let failures = 0
let retryAfter = 0

async function tick({ force = false } = {}) {
  if (busy) return 'busy'
  busy = true
  try {
    await flushUnpushed()
    const now = Date.now()
    if (!force && now < retryAfter) return 'waiting'
    const last = Number(getState('lastSummaryAt') || 0)
    if (!force && now - last < cfg.batch.intervalMinutes * 60000) return 'waiting'
    const threshold = force ? 1 : cfg.batch.minMessages
    const ready = sql.pendingCounts.all().filter(row => row.n >= threshold)
    if (!ready.length) return 'none'
    let made = 0
    for (const { group_id: groupId, n } of ready) {
      const chunks = Math.ceil(n / cfg.batch.maxMessages)
      const size = Math.ceil(n / chunks)
      for (let i = 0; i < chunks; i += 1) {
        const rows = sql.pendingRows.all(groupId, size)
        if (!rows.length) break
        log('INFO', `开始总结 ${groupLabel(groupId)}：${rows.length} 条`)
        const { text, digest } = await summarize(groupId, rows)
        const batch = createBatch(groupId, rows, text, digest)
        saveMarkdown(batch)
        made += 1
      }
    }
    failures = 0
    retryAfter = 0
    setState('lastSummaryAt', Date.now())
    await flushUnpushed()
    return made ? 'done' : 'none'
  } catch (error) {
    failures += 1
    const waitMinutes = Math.min(30, 2 ** failures)
    retryAfter = Date.now() + waitMinutes * 60000
    log('ERROR', `生成总结失败，${waitMinutes} 分钟后重试：${error.message}`)
    return 'error'
  } finally {
    busy = false
  }
}

function statusText() {
  const last = Number(getState('lastSummaryAt') || 0)
  const next = last + cfg.batch.intervalMinutes * 60000
  const counts = sql.pendingCounts.all()
  const lines = [
    `连接：${bot.ready ? `已连接（小号 ${bot.selfId || '未知'}）` : '未连接'}`,
    `上次总结：${last ? `${stamp(last).md} ${stamp(last).hm}` : '还没有'}`,
    `最早下次：${next > Date.now() ? `${stamp(next).md} ${stamp(next).hm}` : '随时（攒够即总结）'}`,
    `触发条件：单群满 ${cfg.batch.minMessages} 条，每批最多 ${cfg.batch.maxMessages} 条`,
    '待总结：',
  ]
  if (!counts.length) lines.push('· 暂无')
  for (const row of counts) lines.push(`· ${groupLabel(row.group_id)}：${row.n} 条`)
  return lines.join('\n')
}

async function handleOwnerCommand(event) {
  const text = messageToText(event.message, event.raw_message).trim()
  if (!text.startsWith('/')) return
  const command = text.slice(1).trim()
  if (command === '状态') return sendToOwner(statusText())
  if (command === '总结') {
    const result = await tick({ force: true })
    const reply = { busy: '正在总结中，请稍候。', none: '目前没有待总结的消息。', error: '总结失败了，详情见日志。' }[result]
    if (reply) await sendToOwner(reply)
    return
  }
  if (command === '帮助') return sendToOwner('/状态 查看待总结条数\n/总结 立即总结所有未总结的消息\n/帮助 显示本说明')
}

async function onEvent(event) {
  if (event.post_type !== 'message') return
  if (event.message_type === 'group') return storeGroupMessage(event)
  if (event.message_type === 'private' && String(event.user_id) === OWNER) return handleOwnerCommand(event)
}

function cleanup() {
  const cutoff = Date.now() - cfg.storage.retentionDays * 86400000
  const removed = sql.cleanupMessages.run(cutoff).changes
  sql.cleanupBatches.run(cutoff)
  if (removed) log('INFO', `已清理 ${removed} 条 ${cfg.storage.retentionDays} 天前的已总结消息`)
}

const bot = new OneBotClient(cfg.onebot, {
  onEvent,
  onOpen: () => {
    flushUnpushed()
  },
})

if (!cfg.llm.apiKey && !process.env[cfg.llm.apiKeyEnv]) {
  log('WARN', `没有配置 llm.apiKey，也没有环境变量 ${cfg.llm.apiKeyEnv}，请求将不带鉴权`)
}

for (const userId of cfg.ignoreUsers) {
  const removed = sql.dropUserPending.run(userId).changes
  if (removed) log('INFO', `已丢弃忽略名单 ${userId} 的 ${removed} 条待总结消息`)
}

if (process.argv.includes('--test-llm')) {
  try {
    const sample = [
      '群名：测试群',
      '时间：12-12 20:00 ~ 20:10',
      '消息数：3',
      '',
      '[20:00] ★阿明（群主）：周六晚上八点开会，大家记得准时',
      '[20:03] 小红：收到',
      '[20:05] 小刚：会议链接发一下？',
    ].join('\n')
    const reply = await chat([
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: sample },
    ])
    const digest = parseDigest(reply)
    console.log(`接口可用：${llmEndpoint()}\n候选模型：${cfg.llm.models.join(' > ')}\n实际使用：${lastModelUsed}\n---\n${digest ? digestToText(digest) : `（没有按 JSON 返回）\n${reply}`}`)
    if (digest) {
      const now = Date.now()
      await renderToFile({ id: 0, group_id: '测试群', start_time: now - 600000, end_time: now, count: 3 }, { ...digest, model: lastModelUsed }, 'test-llm.png')
    }
    process.exit(0)
  } catch (error) {
    console.error(`接口测试失败：${error.message}`)
    process.exit(1)
  }
}

if (process.argv.includes('--preview')) {
  try {
    const [top] = sql.pendingCounts.all()
    if (!top) throw new Error('没有待总结的消息')
    const rows = sql.pendingRows.all(top.group_id, cfg.batch.maxMessages)
    const { text, digest } = await summarize(top.group_id, rows)
    console.log(`模型：${lastModelUsed}，${rows.length} 条\n---\n${text}`)
    if (digest) {
      await renderToFile({ id: 0, group_id: top.group_id, start_time: rows[0].time, end_time: rows.at(-1).time, count: rows.length }, digest, 'preview.png')
    }
    process.exit(0)
  } catch (error) {
    console.error(`预览失败：${error.message}`)
    process.exit(1)
  }
}

log('INFO', `总结程序启动：主号 ${OWNER}，监听 ${cfg.groups.length ? cfg.groups.join(',') : '全部群'}，满 ${cfg.batch.minMessages} 条且间隔 ${cfg.batch.intervalMinutes} 分钟推送`)
bot.connect()
cleanup()
setInterval(() => {
  tick()
}, cfg.batch.checkSeconds * 1000)
setInterval(cleanup, 3600000)

function shutdown() {
  log('INFO', '正在退出')
  bot.close()
  try {
    db.close()
  } catch {}
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
