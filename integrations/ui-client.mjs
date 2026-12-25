const $ = id => document.getElementById(id)
const root = document.documentElement
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'max']
const views = ['home', 'agent', 'setup', 'account', 'clients', 'models', 'help']
const allowedSuites = ['workspace', 'plugins', 'blender', 'mcp', 'browser', 'computer']
const allowedPolicies = ['interactive', 'workspace-write', 'read-only', 'full-auto']
const allowedSandboxes = ['off', 'auto', 'strict']
const pages = [...$('pages').querySelectorAll('a')]
const clients = new Map(pages.filter(a => a.dataset.client).map(a => [a.dataset.client, a]))
const mobile = matchMedia('(max-width: 48rem)')
// Model IDs end up in a copyable shell command, so only plain catalog IDs are offered.
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/

const text = {
  ja: {
    find: 'メニューを検索', copiedId: 'ID をコピー', standard: '指定なし',
    unreachable: ['ゲートウェイから応答がありません', 'Bridge のフォルダで次の診断コマンドを実行してください。接続が復旧すると表示が自動で更新されます。'],
    offline: ['ゲートウェイは稼働中ですが、バックエンドから応答がありません', 'バックエンドの起動状態と接続先を確認してください。'],
    empty: ['利用可能なモデルがありません', '管理画面でアカウントの登録状況と利用権限を確認してください。'],
    account: {
      guest: 'ゲスト',
      ready: '接続済み',
      unavailable: '登録済み・利用不可',
      unknown: '不明',
      offline: '未接続',
    },
    checking: '確認中', running: '稼働中', down: '応答なし', unknown: '不明',
    busy: (active, waiting) => `処理中 ${active - waiting} 件` + (waiting ? `、待機中 ${waiting} 件` : ''),
    stale: '接続が復旧するまで、最後に取得したモデル一覧を表示します。',
    noModels: '利用可能なモデルがありません。',
    noList: 'モデル一覧を取得できません。',
    auto: '既定', pickModel: 'モデルを先に選択',
    copy: 'コピー', copied: 'コピー済み', copyFailed: '選択しました',
    capReady: '利用可能', capMissing: '未検出',
    capExt: (plugins, mcp) => `プラグイン ${plugins} · MCP ${mcp}`,
  },
  en: {
    find: 'Find a page', copiedId: 'Copy ID', standard: 'Default',
    unreachable: ['The gateway is not responding', 'Run this from a terminal in this project’s folder. This page updates by itself once the gateway answers.'],
    offline: ['Cannot reach the backend', 'The gateway is running. Check that the backend is running.'],
    empty: ['No models available yet', 'Import an account, or check account status in the admin console.'],
    account: {
      guest: 'Guest',
      ready: 'Connected',
      unavailable: 'Registered, unavailable',
      unknown: 'Unknown',
      offline: 'Offline',
    },
    checking: 'Checking', running: 'Running', down: 'Not responding', unknown: 'Unknown',
    busy: (active, waiting) => `${active - waiting} running` + (waiting ? `, ${waiting} waiting for a limit reset` : ''),
    stale: 'This is the last known list. The models cannot be used until the connection is back.',
    noModels: 'Available models will appear here.',
    noList: 'Models appear here once the connection works.',
    auto: 'Default', pickModel: 'Choose a model first',
    copy: 'Copy', copied: 'Copied', copyFailed: 'Selected',
    capReady: 'Detected', capMissing: 'Not detected',
    capExt: (plugins, mcp) => `${plugins} plugin(s) · ${mcp} MCP`,
  },
}

let capabilities = null

let lang = 'en'
let status = null
let reachable = null
let drawn = ''
let picked = ''
let returnFocus
let pick = { model: '', thinking: '' }

// Unchanged text is left alone so the live region stays quiet between polls.
function put(id, value) {
  if ($(id).textContent !== value) $(id).textContent = value
}

function element(tag, value, className) {
  const node = document.createElement(tag)
  if (value) node.textContent = value
  if (className) node.className = className
  return node
}

function loopback(value) {
  try {
    const url = new URL(value)
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    return local && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}

function parse(data) {
  const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0
  if (typeof data?.online !== 'boolean' || !Array.isArray(data.models)) throw new Error('Unexpected status response')
  return {
    online: data.online,
    customSettings: data.customSettings === true,
    account: ['guest', 'ready', 'unavailable'].includes(data.account) ? data.account : undefined,
    backend: loopback(data.backendUrl),
    active: count(data.active),
    waiting: count(data.waiting),
    models: data.models.filter(model => typeof model?.id === 'string').map(({ id, name, efforts }) => ({
      id, name: typeof name === 'string' && name ? name : id,
      efforts: Array.isArray(efforts) ? levels.filter(level => efforts.includes(level)) : [],
    })),
  }
}

function currentState() {
  if (reachable === null) return 'loading'
  if (!reachable) return 'unreachable'
  if (!status.online) return 'offline'
  return status.models.length ? 'ready' : 'empty'
}

function accountText(state) {
  const t = text[lang]
  if (state === 'loading') return t.checking
  if (state === 'offline' || state === 'unreachable') return t.account.offline
  return t.account[status.account] ?? t.account.unknown
}

function renderModels(state) {
  const t = text[lang]
  const models = status?.models ?? []
  $('models-table').hidden = !models.length
  $('models-note').hidden = state === 'ready'
  let note = models.length ? t.stale : t.noList
  if (state === 'loading') note = t.checking
  if (state === 'empty') note = t.noModels
  put('models-note', note)

  // Rebuilding on every poll would drop text selection and the scroll position.
  const key = lang + JSON.stringify(models)
  if (key === drawn) return
  drawn = key
  $('models-body').replaceChildren(...models.map(model => {
    const row = element('tr')
    const name = element('th', model.name)
    name.scope = 'row'
    const id = element('td')
    const tools = element('div', '', 'model-id')
    const button = element('button', '', 'copy-id')
    button.setAttribute('aria-label', t.copiedId + ' ' + model.id)
    button.title = t.copiedId
    button.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>'
    tools.append(element('code', model.id), button)
    id.append(tools)
    row.append(name, id, element('td', model.efforts.join(' · ') || t.standard))
    return row
  }))
}

// Options are rebuilt only when their content changes, so an open menu is not reset by polling.
function fill(select, options, value, disabled) {
  const key = JSON.stringify(options)
  if (select.dataset.key !== key) {
    select.dataset.key = key
    select.replaceChildren(...options.map(([optionValue, label]) => {
      const option = element('option', label)
      option.value = optionValue
      return option
    }))
  }
  select.value = value
  select.disabled = disabled
}

function renderPicker() {
  const t = text[lang]
  const models = (status?.models ?? []).filter(model => safeId.test(model.id))
  const model = models.find(item => item.id === pick.model)
    ?? models.find(item => item.id === 'gemini-auto')
    ?? models[0]
  pick.model = model?.id ?? ''
  const efforts = model?.efforts ?? []
  if (!efforts.includes(pick.thinking)) pick.thinking = ''
  const options = models.map(({ id, name }) => [id, id === name ? id : `${name} · ${id}`])
  fill($('pick-model'), options, pick.model, !model)
  fill($('pick-thinking'), [['', model ? t.auto : t.pickModel], ...efforts.map(level => [level, level])], pick.thinking, !efforts.length)

  const flags = [pick.model && '--model ' + pick.model, pick.thinking && '--thinking ' + pick.thinking]
  const once = ['node integrations/gemini-web.mjs', picked, ...flags].filter(Boolean).join(' ')
  put('run-once', once)
  const profile = 'node integrations/gemini-web.mjs codex-profile --model ' + (pick.model || 'gemini-auto')
  put('run-profile', profile)
  renderAgentBuilder(models, model, efforts, t)
}

function renderCapabilities() {
  const t = text[lang]
  if (!capabilities) {
    for (const id of ['cap-workspace', 'cap-sandbox', 'cap-blender', 'cap-browser', 'cap-computer', 'cap-ext']) put(id, t.checking)
    return
  }
  put('cap-workspace', capabilities.workspace ? t.capReady : t.capMissing)
  const sbxLabel = capabilities.sandbox
    ? `${t.capReady} (${capabilities.sandboxBackend})`
    : t.capMissing
  put('cap-sandbox', sbxLabel)
  put('cap-blender', capabilities.blender ? t.capReady : t.capMissing)
  put('cap-browser', capabilities.browser ? t.capReady : t.capMissing)
  put('cap-computer', capabilities.computer ? t.capReady : t.capMissing)
  put('cap-ext', t.capExt(capabilities.plugins, capabilities.mcp))
}

function renderAgentBuilder(models, model, efforts, t) {
  fill($('agent-model'), models.map(({ id, name }) => [id, id === name ? id : `${name} · ${id}`]), pick.model, !model)
  fill($('agent-thinking'), [['', model ? t.auto : t.pickModel], ...efforts.map(level => [level, level])], pick.thinking, !efforts.length)
  const selectedSuites = [...document.querySelectorAll('[data-suite]')]
    .filter(box => box.checked && allowedSuites.includes(box.dataset.suite))
    .map(box => box.dataset.suite)
  const suitesArg = selectedSuites.length === 0 ? 'none'
    : selectedSuites.length === allowedSuites.length ? 'all'
      : selectedSuites.join(',') === 'workspace,plugins,blender,mcp,browser' ? '' : selectedSuites.join(',')
  const policy = allowedPolicies.includes($('agent-policy').value) ? $('agent-policy').value : 'interactive'
  const sandbox = allowedSandboxes.includes($('agent-sandbox').value) ? $('agent-sandbox').value : 'off'
  const agentParts = [
    'node integrations/gemini-web.mjs agent',
    pick.model && '--model ' + pick.model,
    pick.thinking && '--thinking ' + pick.thinking,
    suitesArg && '--tools ' + suitesArg,
    policy !== 'interactive' && '--policy ' + policy,
    sandbox !== 'off' && '--sandbox ' + sandbox,
    $('agent-headed').checked && '--headed',
  ].filter(Boolean)
  put('run-agent', agentParts.join(' '))
  const mcpSuites = selectedSuites.filter(s => s !== 'mcp')
  const mcpParts = [
    'node integrations/gemini-web.mjs mcp-serve',
    '--tools ' + (mcpSuites.join(',') || 'workspace'),
    sandbox !== 'off' && '--sandbox ' + sandbox,
  ].filter(Boolean)
  put('run-mcp', mcpParts.join(' '))
}

async function pollCapabilities() {
  try {
    const response = await fetch('/ui/capabilities', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) })
    if (!response.ok) return
    const data = await response.json()
    capabilities = {
      workspace: data.workspace === true,
      sandbox: data.sandbox === true,
      sandboxBackend: ['seatbelt', 'bubblewrap'].includes(data.sandboxBackend) ? data.sandboxBackend : 'none',
      blender: data.blender === true,
      browser: data.browser === true,
      computer: data.computer === true,
      plugins: Number.isSafeInteger(data.plugins) && data.plugins >= 0 ? data.plugins : 0,
      mcp: Number.isSafeInteger(data.mcp) && data.mcp >= 0 ? data.mcp : 0,
    }
    renderCapabilities()
  } catch { /* Non-fatal capability probe. */ }
}

function render() {
  const t = text[lang]
  const state = currentState()
  const count = status?.models.length ?? 0
  const [headline, detail] = t[state] ?? ['', '']
  root.dataset.state = state
  for (const node of document.querySelectorAll('[data-for]')) {
    node.hidden = !node.dataset.for.split(' ').includes(state)
  }
  put('headline', headline)
  put('detail', detail)
  put('account-state', accountText(state))
  put('home-account', accountText(state))

  const known = state !== 'loading' && state !== 'unreachable'
  $('account-warning').hidden = !known || !status.online || status.account !== 'unavailable'
  $('launch-settings').hidden = state !== 'ready' || !status.customSettings
  if (known) {
    put('gateway-state', status.active ? t.busy(status.active, status.waiting) : t.running)
    put('backend-state', status.online ? t.running : t.down)
  } else {
    put('gateway-state', state === 'loading' ? t.checking : t.down)
    put('backend-state', state === 'loading' ? t.checking : t.unknown)
  }
  put('model-count', known && status.online ? String(count) : '')
  put('gateway-host', location.host)
  if (status?.backend) put('backend-host', status.backend.host)

  // Console links stay inert until the backend answers, so they never open a dead page.
  for (const link of document.querySelectorAll('[data-console]')) {
    if (known && status.online && status.backend) link.href = new URL(link.dataset.console, status.backend.origin + '/').href
    else link.removeAttribute('href')
  }
  renderModels(state)
  renderPicker()
  renderCapabilities()
}

function filterPages() {
  const query = $('find').value.trim().toLowerCase()
  for (const link of pages) {
    const label = link.textContent + ' ' + (link.dataset.client || link.dataset.nav)
    link.hidden = !label.toLowerCase().includes(query)
  }
  $('clients-label').hidden = !pages.some(link => link.dataset.client && !link.hidden)
  $('no-match').hidden = pages.some(link => !link.hidden)
}

function menu(open) {
  document.querySelector('.workspace').classList.toggle('open', open)
  $('menu').setAttribute('aria-expanded', String(open))
  if (!open) {
    $('find').value = ''
    filterPages()
  }
}

function showClients(trigger) {
  returnFocus = trigger
  menu(mobile.matches)
  const link = clients.get(picked) ?? clients.values().next().value
  link.focus()
}

function route(moveFocus) {
  const [name, id] = location.hash.slice(1).split('/')
  const clientIndex = name === 'clients' && !clients.has(id)
  const view = views.includes(name) && !clientIndex ? name : 'home'
  if (view === 'clients') picked = id
  if (moveFocus) {
    menu(false)
    returnFocus = null
  }
  for (const section of document.querySelectorAll('[data-view]')) {
    section.hidden = !section.dataset.view.split(' ').includes(view)
  }
  for (const link of pages) {
    const selected = view === 'clients' ? link.dataset.client === picked : link.dataset.nav === view
    if (selected) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  for (const node of document.querySelectorAll('[data-pick]')) {
    node.hidden = !node.dataset.pick.split(' ').includes(picked)
  }
  put('client-title', clients.get(picked)?.textContent ?? '')
  $('models-h').setAttribute('aria-level', view === 'models' ? '1' : '2')
  if (view === 'agent' && !capabilities) void pollCapabilities()
  renderPicker()
  const heading = $('view-' + view).querySelector('h1, h2')
  const title = (heading.querySelector(`[lang="${lang}"]`) ?? heading).textContent
  document.title = title + ' · Gemini Web Bridge'
  if (moveFocus) {
    window.scrollTo(0, 0)
    heading.focus({ preventScroll: true })
  }
}

function setLanguage(next) {
  lang = next
  root.lang = next
  for (const node of document.querySelectorAll('[data-label-ja]')) {
    node.setAttribute('aria-label', next === 'ja' ? node.dataset.labelJa : node.dataset.labelEn)
  }
  $('find').placeholder = text[next].find
  for (const button of document.querySelectorAll('[data-lang]')) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === next))
  }
  for (const button of document.querySelectorAll('.copy')) button.textContent = text[next].copy
  render()
  route(false)
}

let timer
let polling = false
async function poll() {
  if (polling) return
  polling = true
  clearTimeout(timer)
  try {
    const response = await fetch('/ui/status', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000) })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    status = parse(await response.json())
    reachable = true
  } catch (error) {
    console.warn('Status check failed:', error.message)
    reachable = false
  }
  polling = false
  render()
  if (!document.hidden) timer = setTimeout(poll, 5000)
}

async function copy(button) {
  const code = button.previousElementSibling
  let copied = true
  try {
    await navigator.clipboard.writeText(code.textContent)
  } catch {
    getSelection().selectAllChildren(code)
    copied = false
  }
  const done = copied ? text[lang].copied : text[lang].copyFailed
  const icon = button.querySelector('use')
  if (icon) icon.setAttribute('href', copied ? '#i-check' : '#i-select')
  else button.textContent = done
  button.dataset.done = done
  put('copied', done)
  setTimeout(() => {
    if (icon) icon.setAttribute('href', '#i-copy')
    else button.textContent = text[lang].copy
    delete button.dataset.done
    put('copied', '')
  }, 1800)
}

for (const cmd of document.querySelectorAll('.cmd')) {
  const button = element('button', '', 'copy')
  button.type = 'button'
  cmd.append(button)
}
document.addEventListener('click', event => {
  const link = event.target.closest('a[href^="#"]')
  if (link && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    if (link.hash === '#clients') {
      event.preventDefault()
      showClients(link)
    } else if (link.hash === '#main') {
      event.preventDefault()
      menu(false)
      $('main').focus()
    } else if (link.hash === location.hash) {
      event.preventDefault()
      route(true)
    }
  }
  const button = event.target.closest('button')
  if (button?.matches('.copy, .copy-id') && !button.dataset.done) copy(button)
  if (button?.dataset.lang) {
    setLanguage(button.dataset.lang)
    try { localStorage.setItem('gwb-lang', lang) } catch { /* Private mode keeps the choice for this page only. */ }
  }
})
$('pick-model').addEventListener('change', event => {
  pick = { model: event.target.value, thinking: '' }
  renderPicker()
})
$('pick-thinking').addEventListener('change', event => {
  pick.thinking = event.target.value
  renderPicker()
})
$('agent-model').addEventListener('change', event => {
  pick = { model: event.target.value, thinking: '' }
  renderPicker()
})
$('agent-thinking').addEventListener('change', event => {
  pick.thinking = event.target.value
  renderPicker()
})
$('agent-policy').addEventListener('change', () => renderPicker())
$('agent-sandbox').addEventListener('change', () => renderPicker())
$('agent-headed').addEventListener('change', () => renderPicker())
for (const box of document.querySelectorAll('[data-suite]')) {
  box.addEventListener('change', () => renderPicker())
}
$('agent-refresh').addEventListener('click', async () => {
  $('agent-refresh').disabled = true
  await pollCapabilities()
  $('agent-refresh').disabled = false
})
$('retry').addEventListener('click', async () => {
  $('retry').disabled = true
  await poll()
  $('retry').disabled = false
})
window.addEventListener('hashchange', () => route(true))
document.addEventListener('visibilitychange', () => document.hidden ? clearTimeout(timer) : poll())

mobile.addEventListener('change', () => menu(false))
$('menu').addEventListener('click', () => {
  returnFocus = $('menu')
  menu($('menu').getAttribute('aria-expanded') !== 'true')
})
$('find').addEventListener('input', filterPages)
$('shortcut').textContent = navigator.platform.startsWith('Mac') ? '⌘ K' : 'Ctrl K'
document.addEventListener('keydown', event => {
  const find = $('find')
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    if (!$('sidebar').contains(event.target)) returnFocus = event.target
    if (mobile.matches) menu(true)
    find.focus()
    find.select()
  } else if (event.key === 'Escape' && ($('sidebar').contains(event.target) || $('menu').ariaExpanded === 'true')) {
    event.preventDefault()
    menu(false)
    const target = returnFocus ?? (mobile.matches ? $('menu') : $('main'))
    target.focus()
    returnFocus = null
  } else if (event.target === find && event.key === 'Enter' && !event.isComposing) {
    pages.find(link => !link.hidden)?.click()
  } else if (event.target === find || pages.includes(event.target)) {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const visible = [find, ...pages.filter(link => !link.hidden)]
    const index = visible.indexOf(event.target)
    const step = event.key === 'ArrowDown' ? 1 : -1
    visible.at((index + step) % visible.length).focus()
  }
})

let saved
try { saved = localStorage.getItem('gwb-lang') } catch { /* Browser defaults apply. */ }
setLanguage(saved === 'ja' || saved === 'en' ? saved : navigator.language.startsWith('ja') ? 'ja' : 'en')
if (location.hash === '#clients') showClients($('menu'))
poll()
