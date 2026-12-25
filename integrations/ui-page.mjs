export default String.raw`<!doctype html>
<html lang="ja" data-state="loading">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Gemini Web Bridge</title>
  <link rel="stylesheet" href="font.css">
  <link rel="stylesheet" href="app.css">
  <script src="app.js" defer></script>
</head>
<body>
  <svg class="defs" aria-hidden="true" focusable="false">
    <symbol id="i-out" viewBox="0 0 16 16"><path d="M6.5 3.5h-3v9h9v-3M9.5 2.5h4v4M13.5 2.5l-6 6"/></symbol>
    <symbol id="i-home" viewBox="0 0 16 16"><path d="M2 9h3l2-6 3 10 2-6 1 2h2"/></symbol>
    <symbol id="i-account" viewBox="0 0 16 16"><path d="M11 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM2.5 14c0-5.6 11-5.6 11 0"/></symbol>
    <symbol id="i-models" viewBox="0 0 16 16"><path d="M1.5 5 8 1.8 14.5 5 8 8.2 1.5 5ZM1.5 8 8 11.2 14.5 8M1.5 11 8 14.2l6.5-3.2"/></symbol>
    <symbol id="i-help" viewBox="0 0 16 16"><path d="M2 2.5h12v11H2zM4.5 6l2 2-2 2M8.5 10H11"/></symbol>
    <symbol id="i-refresh" viewBox="0 0 16 16"><path d="M13.5 6A5.6 5.6 0 1 0 13.3 11M13.5 2.5V6h-3.6"/></symbol>
    <symbol id="i-search" viewBox="0 0 16 16"><path d="M11.5 7a4.8 4.8 0 1 1-9.6 0 4.8 4.8 0 0 1 9.6 0Zm-1.2 3.2 3.9 4"/></symbol>
    <symbol id="i-menu" viewBox="0 0 16 16"><path d="M2 4h12M2 8h12M2 12h12"/></symbol>
    <symbol id="i-setup" viewBox="0 0 16 16"><path d="M2 5h3m4 0h5M2 11h6m4 0h2"/><circle cx="7" cy="5" r="2"/><circle cx="10" cy="11" r="2"/></symbol>
    <symbol id="i-agent" viewBox="0 0 16 16"><path d="M8 2v2M4.5 4h7A1.5 1.5 0 0 1 13 5.5v5A1.5 1.5 0 0 1 11.5 12h-7A1.5 1.5 0 0 1 3 10.5v-5A1.5 1.5 0 0 1 4.5 4ZM6 8h.01M10 8h.01M6 10.2h4M2 7.5h1M13 7.5h1"/></symbol>
    <symbol id="i-check" viewBox="0 0 16 16"><path d="M2 8l4 4 8-9"/></symbol>
    <symbol id="i-select" viewBox="0 0 16 16"><path d="M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4"/></symbol>
    <symbol id="i-copy" viewBox="0 0 16 16"><path d="M5.5 5.5h8v9h-8zM10 3V1.5H2.5V11H3"/></symbol>
  </svg>
  <a class="skip" href="#main"><span lang="ja">本文へ移動</span><span lang="en">Skip to content</span></a>
  <div class="workspace">
    <header id="home">
      <button type="button" id="menu" aria-expanded="false" aria-controls="sidebar" data-label-ja="メニュー" data-label-en="Menu"><svg class="icon" aria-hidden="true"><use href="#i-menu"/></svg></button>
      <a class="name" href="#home">Gemini Web Bridge</a>
    </header>
    <nav id="sidebar" data-label-ja="ナビゲーション" data-label-en="Navigation">
      <label class="search">
        <svg class="icon" aria-hidden="true"><use href="#i-search"/></svg><input id="find" type="search" autocomplete="off" data-label-ja="メニューを検索" data-label-en="Find a page">
        <kbd id="shortcut"></kbd>
      </label>
      <div id="pages">
        <a href="#home" data-nav="home"><svg class="icon" aria-hidden="true"><use href="#i-home"/></svg><span lang="ja">接続状況</span><span lang="en">Overview</span></a>
        <a href="#agent" data-nav="agent"><svg class="icon" aria-hidden="true"><use href="#i-agent"/></svg><span lang="ja">エージェント</span><span lang="en">Agent &amp; Tools</span></a>
        <a href="#setup" data-nav="setup"><svg class="icon" aria-hidden="true"><use href="#i-setup"/></svg><span lang="ja">クライアント一括設定</span><span lang="en">Client setup</span></a>
        <a href="#account" data-nav="account"><svg class="icon" aria-hidden="true"><use href="#i-account"/></svg><span lang="ja">アカウント</span><span lang="en">Accounts</span></a>
        <a href="#models" data-nav="models"><svg class="icon" aria-hidden="true"><use href="#i-models"/></svg><span lang="ja">モデル</span><span lang="en">Models</span></a>
        <a href="#help" data-nav="help"><svg class="icon" aria-hidden="true"><use href="#i-help"/></svg><span lang="ja">診断</span><span lang="en">Diagnostics</span></a>
        <h2 id="clients-label"><span lang="ja">クライアント</span><span lang="en">Clients</span></h2>
        <a href="#clients/codex" data-client="codex">Codex CLI</a>
        <a href="#clients/opencode" data-client="opencode">OpenCode</a>
        <a href="#clients/pi" data-client="pi">Pi</a>
        <a href="#clients/dsh" data-client="dsh">DSH</a>
        <a href="#clients/hermes" data-client="hermes">Hermes</a>
        <a href="#clients/vibe" data-client="vibe">Mistral Vibe</a>
        <a href="#clients/aider" data-client="aider">Aider</a>
        <p id="no-match" hidden><span lang="ja">該当する項目がありません</span><span lang="en">No matches</span></p>
      </div>
      <footer>
        <a data-console="" target="_blank" rel="noopener noreferrer"><span lang="ja">管理画面</span><span lang="en">Admin console</span><svg class="icon" aria-hidden="true"><use href="#i-out"/></svg></a>
        <div class="langs" role="group" data-label-ja="表示言語" data-label-en="Language">
          <button type="button" data-lang="ja" lang="ja">日本語</button>
          <button type="button" data-lang="en" lang="en">English</button>
        </div>
      </footer>
    </nav>
    <main id="main" tabindex="-1">
      <section data-view="home" id="view-home">
        <div class="head">
          <h1 tabindex="-1"><span lang="ja">接続状況</span><span lang="en">Overview</span></h1>
          <button type="button" id="retry"><svg class="icon" aria-hidden="true"><use href="#i-refresh"/></svg><span lang="ja">再確認</span><span lang="en">Refresh</span></button>
        </div>
        <div role="status" class="problem" data-for="offline unreachable empty">
          <strong id="headline"></strong>
          <p id="detail"></p>
          <span class="cmd" data-for="offline unreachable"><code>node integrations/serve.mjs --doctor</code></span>
        </div>
        <div class="connection">
          <div class="diagram">
            <svg class="bridge" viewBox="0 0 1120 222" aria-hidden="true" focusable="false">
          <path class="gap" d="M0 178H420"/>
          <g class="span span-client"><path class="cable" d="M420 169.2L120 176M420 162.4L133.6 176M420 155.5L147.3 176M420 148.7L160.9 176M420 141.9L174.5 176M420 135.1L188.2 176M420 128.3L201.8 176M420 121.5L215.5 176M420 114.6L229.1 176M420 107.8L242.7 176M420 101L256.4 176M420 94.2L270 176M420 87.4L283.6 176M420 80.5L297.3 176M420 73.7L310.9 176M420 66.9L324.5 176M420 60.1L338.2 176M420 53.3L351.8 176M420 46.5L365.5 176M420 39.6L379.1 176M420 32.8L392.7 176M420 26L406.4 176M400 93.5V176M380 115.5V176M360 130.2V176M340 140.9V176M320 149.2V176M300 155.7V176M280 160.9V176M260 165.1V176M240 168.4V176M220 170.9V176M200 172.9V176M180 174.3V176M160 175.3V176M140 175.8V176"/><path class="deck" d="M0 178H420"/><path class="truss" d="M0 182L7 190L14 182L21 190L28 182L35 190L42 182L49 190L56 182L63 190L70 182L77 190L84 182L91 190L98 182L105 190L112 182L119 190L126 182L133 190L140 182L147 190L154 182L161 190L168 182L175 190L182 182L189 190L196 182L203 190L210 182L217 190L224 182L231 190L238 182L245 190L252 182L259 190L266 182L273 190L280 182L287 190L294 182L301 190L308 182L315 190L322 182L329 190L336 182L343 190L350 182L357 190L364 182L371 190L378 182L385 190L392 182L399 190L406 182L413 190L420 182M0 191H420"/></g>
          <path class="gap" d="M420 178H700"/>
          <g class="span span-backend"><path class="cable" d="M420 169.2L610 176M420 162.4L601.4 176M420 155.5L592.7 176M420 148.7L584.1 176M420 141.9L575.5 176M420 135.1L566.8 176M420 128.3L558.2 176M420 121.5L549.5 176M420 114.6L540.9 176M420 107.8L532.3 176M420 101L523.6 176M420 94.2L515 176M420 87.4L506.4 176M420 80.5L497.7 176M420 73.7L489.1 176M420 66.9L480.5 176M420 60.1L471.8 176M420 53.3L463.2 176M420 46.5L454.5 176M420 39.6L445.9 176M420 32.8L437.3 176M420 26L428.6 176M432.7 93.5V176M445.3 115.5V176M458 130.2V176M470.7 140.9V176M483.3 149.2V176M496 155.7V176M508.7 160.9V176M521.3 165.1V176M534 168.4V176M546.7 170.9V176M559.3 172.9V176M572 174.3V176M584.7 175.3V176M597.3 175.8V176M700 169.2L510 176M700 162.4L518.6 176M700 155.5L527.3 176M700 148.7L535.9 176M700 141.9L544.5 176M700 135.1L553.2 176M700 128.3L561.8 176M700 121.5L570.5 176M700 114.6L579.1 176M700 107.8L587.7 176M700 101L596.4 176M700 94.2L605 176M700 87.4L613.6 176M700 80.5L622.3 176M700 73.7L630.9 176M700 66.9L639.5 176M700 60.1L648.2 176M700 53.3L656.8 176M700 46.5L665.5 176M700 39.6L674.1 176M700 32.8L682.7 176M700 26L691.4 176M687.3 93.5V176M674.7 115.5V176M662 130.2V176M649.3 140.9V176M636.7 149.2V176M624 155.7V176M611.3 160.9V176M598.7 165.1V176M586 168.4V176M573.3 170.9V176M560.7 172.9V176M548 174.3V176M535.3 175.3V176M522.7 175.8V176"/><path class="deck" d="M420 178H700"/><path class="truss" d="M420 182L427 190L434 182L441 190L448 182L455 190L462 182L469 190L476 182L483 190L490 182L497 190L504 182L511 190L518 182L525 190L532 182L539 190L546 182L553 190L560 182L567 190L574 182L581 190L588 182L595 190L602 182L609 190L616 182L623 190L630 182L637 190L644 182L651 190L658 182L665 190L672 182L679 190L686 182L693 190L700 182M420 191H700"/></g>
          <path class="gap" d="M700 178H1120"/>
          <g class="span span-gemini"><path class="cable" d="M700 169.2L1000 176M700 162.4L986.4 176M700 155.5L972.7 176M700 148.7L959.1 176M700 141.9L945.5 176M700 135.1L931.8 176M700 128.3L918.2 176M700 121.5L904.5 176M700 114.6L890.9 176M700 107.8L877.3 176M700 101L863.6 176M700 94.2L850 176M700 87.4L836.4 176M700 80.5L822.7 176M700 73.7L809.1 176M700 66.9L795.5 176M700 60.1L781.8 176M700 53.3L768.2 176M700 46.5L754.5 176M700 39.6L740.9 176M700 32.8L727.3 176M700 26L713.6 176M720 93.5V176M740 115.5V176M760 130.2V176M780 140.9V176M800 149.2V176M820 155.7V176M840 160.9V176M860 165.1V176M880 168.4V176M900 170.9V176M920 172.9V176M940 174.3V176M960 175.3V176M980 175.8V176"/><path class="deck" d="M700 178H1120"/><path class="truss" d="M700 182L707 190L714 182L721 190L728 182L735 190L742 182L749 190L756 182L763 190L770 182L777 190L784 182L791 190L798 182L805 190L812 182L819 190L826 182L833 190L840 182L847 190L854 182L861 190L868 182L875 190L882 182L889 190L896 182L903 190L910 182L917 190L924 182L931 190L938 182L945 190L952 182L959 190L966 182L973 190L980 182L987 190L994 182L1001 190L1008 182L1015 190L1022 182L1029 190L1036 182L1043 190L1050 182L1057 190L1064 182L1071 190L1078 182L1085 190L1092 182L1099 190L1106 182L1113 190L1120 182M700 191H1120"/></g>
          <path class="tower tower-gateway" d="M420 4L422.2 40L423.6 172L425 180L423 198L420 220L417 198L415 180L416.4 172L417.8 40Z"/><path class="tower tower-backend" d="M700 4L702.2 40L703.6 172L705 180L703 198L700 220L697 198L695 180L696.4 172L697.8 40Z"/>
          <path class="water" d="M362 200H404M436 200H478M382 208H406M434 208H458M400 216H410M430 216H440M642 200H684M716 200H758M662 208H686M714 208H738M680 216H690M710 216H720"/>
          <path class="star" d="M560 33Q565.0 53.0 585 58Q565.0 63.0 560 83Q555.0 63.0 535 58Q555.0 53.0 560 33Z"/>
        </svg>
          </div>
          <dl class="services">
            <div><dt><span lang="ja">ゲートウェイ</span><span lang="en">Gateway</span></dt><dd id="gateway-host"></dd><dd id="gateway-state"></dd></div>
            <div><dt><span lang="ja">バックエンド</span><span lang="en">Backend</span></dt><dd id="backend-host"></dd><dd id="backend-state"></dd></div>
            <div><dt><span lang="ja">アカウント</span><span lang="en">Account</span></dt><dd id="home-account"></dd><dd><a href="#account"><span lang="ja">インポート</span><span lang="en">Import</span></a></dd></div>
          </dl>
        </div>
        <div class="mobile-clients"><a href="#setup"><span lang="ja">クライアント一括設定</span><span lang="en">Client setup</span></a></div>
      </section>

      <section data-view="home models" id="view-models">
        <div class="head">
          <h2 id="models-h" tabindex="-1"><span lang="ja">モデル</span><span lang="en">Models</span> <span id="model-count"></span></h2>
          <a data-console="models" target="_blank" rel="noopener noreferrer"><span lang="ja">モデルを管理</span><span lang="en">Manage models</span><svg class="icon" aria-hidden="true"><use href="#i-out"/></svg></a>
        </div>
        <p id="models-note" hidden></p>
        <table id="models-table" aria-labelledby="models-h" hidden>
          <thead><tr><th><span lang="ja">モデル名</span><span lang="en">Name</span></th><th><span lang="ja">モデル ID</span><span lang="en">Model ID</span></th><th><span lang="ja">思考レベル</span><span lang="en">Thinking levels</span></th></tr></thead>
          <tbody id="models-body"></tbody>
        </table>
      </section>

      <section data-view="agent" id="view-agent" hidden>
        <div class="head">
          <h1 tabindex="-1"><span lang="ja">エージェント・ローカルツール基盤</span><span lang="en">Agent &amp; Local Tools</span></h1>
          <button type="button" id="agent-refresh"><svg class="icon" aria-hidden="true"><use href="#i-refresh"/></svg><span lang="ja">環境を確認</span><span lang="en">Check tools</span></button>
        </div>
        <p><span lang="ja">Gemini Web モデルからローカル CLI、Headless Blender、MCP（ローカル / リモート）、Browser Use（CDP）、Computer Use を横断する自律的な Agent ワークフローを実行できます。</span><span lang="en">Run iterative multi-tool workflows from Gemini Web models across local CLIs, Headless Blender, local and remote MCP servers, Browser Use (CDP), and Computer Use.</span></p>
        <dl class="services" id="agent-caps">
          <div><dt>Workspace · CLI</dt><dd><span lang="ja">ファイル操作・CLI・Python</span><span lang="en">Files, CLI &amp; Python</span></dd><dd id="cap-workspace"></dd></div>
          <div><dt>OS Sandbox</dt><dd><span lang="ja">カーネル隔離 (Seatbelt / bwrap)</span><span lang="en">Kernel isolation (Seatbelt / bwrap)</span></dd><dd id="cap-sandbox"></dd></div>
          <div><dt>Blender Headless</dt><dd><span lang="ja">3D 生成・編集・レンダリング・出力</span><span lang="en">3D creation, editing, render &amp; export</span></dd><dd id="cap-blender"></dd></div>
          <div><dt>Browser Use</dt><dd><span lang="ja">Chrome / Chromium CDP 自動操作</span><span lang="en">Zero-dependency CDP automation</span></dd><dd id="cap-browser"></dd></div>
          <div><dt>Computer Use</dt><dd><span lang="ja">デスクトップ画面・GUI 操作</span><span lang="en">Desktop screen &amp; GUI control</span></dd><dd id="cap-computer"></dd></div>
          <div><dt>Plugins · MCP</dt><dd><span lang="ja">カスタムツール・MCP サーバー</span><span lang="en">Custom manifests &amp; MCP servers</span></dd><dd id="cap-ext"></dd></div>
        </dl>
        <div class="part">
          <h2><span lang="ja">対話型・単発 Agent の起動</span><span lang="en">Launch the built-in Agent</span></h2>
          <p class="small"><span lang="ja">Bridge のフォルダで実行してください。レンダリング画像やスクリーンショットはマルチモーダル結果として Gemini Web モデルへ返却されます。</span><span lang="en">Run in the Bridge folder. Rendered images, screenshots and generated files are returned directly to the Gemini Web model.</span></p>
          <div class="picks">
            <label><span lang="ja">モデル</span><span lang="en">Model</span><select id="agent-model"></select></label>
            <label><span lang="ja">思考レベル</span><span lang="en">Thinking level</span><select id="agent-thinking"></select></label>
            <label><span lang="ja">権限ポリシー</span><span lang="en">Permission policy</span>
              <select id="agent-policy">
                <option value="interactive">interactive</option>
                <option value="workspace-write">workspace-write</option>
                <option value="read-only">read-only</option>
                <option value="full-auto">full-auto</option>
              </select>
            </label>
            <label><span lang="ja">OS サンドボックス</span><span lang="en">OS sandbox</span>
              <select id="agent-sandbox">
                <option value="off">off</option>
                <option value="auto">auto</option>
                <option value="strict">strict</option>
              </select>
            </label>
          </div>
          <div class="checks" role="group" data-label-ja="有効化するツール群" data-label-en="Enabled tool suites">
            <label><input type="checkbox" data-suite="workspace" checked> Workspace &amp; CLI</label>
            <label><input type="checkbox" data-suite="plugins" checked> Plugins</label>
            <label><input type="checkbox" data-suite="blender" checked> Blender</label>
            <label><input type="checkbox" data-suite="mcp" checked> MCP</label>
            <label><input type="checkbox" data-suite="browser" checked> Browser</label>
            <label><input type="checkbox" data-suite="computer"> Computer Use</label>
            <label><input type="checkbox" id="agent-headed"> <span lang="ja">ブラウザ画面を表示</span><span lang="en">Headed browser</span></label>
          </div>
          <span class="cmd"><code id="run-agent">node integrations/gemini-web.mjs agent</code></span>
        </div>
        <div class="part">
          <h2><span lang="ja">MCP サーバーとして既存クライアントへ公開</span><span lang="en">Expose Bridge tools as an MCP server</span></h2>
          <p><span lang="ja">Gemini Desktop、Pi、Claude、Codex CLI、OpenCode 等から Bridge のローカルツール（Blender、Browser Use、Computer Use、カスタムプラグイン）を標準 stdio MCP 経由で利用できます。</span><span lang="en">Mount Bridge’s local tools (Blender, Browser Use, Computer Use and custom plugins) in Gemini Desktop, Pi, Claude, Codex CLI or OpenCode over stdio MCP.</span></p>
          <span class="cmd"><code id="run-mcp">node integrations/gemini-web.mjs mcp-serve --tools workspace,plugins,blender,browser</code></span>
        </div>
        <div class="part">
          <h2><span lang="ja">ツール環境の診断・認証確認・カスタム CLI 追加</span><span lang="en">Check environment, auth session &amp; add custom CLI tools</span></h2>
          <span class="cmd"><code>node integrations/gemini-web.mjs tools check</code></span>
          <span class="cmd"><code>node integrations/gemini-web.mjs auth status</code></span>
          <span class="cmd"><code>node integrations/gemini-web.mjs tools list</code></span>
        </div>
      </section>

      <section data-view="setup" id="view-setup" hidden>
        <h1 tabindex="-1"><span lang="ja">クライアント一括設定</span><span lang="en">Client setup</span></h1>
        <p><span lang="ja">利用するクライアントを先にインストールしてください。コマンドは Gemini Web Bridge のフォルダで実行します。</span><span lang="en">Install the clients you want to use first. Run these commands in the Gemini Web Bridge folder.</span></p>
        <div class="part">
          <h2><span lang="ja">Pi、DSH、Hermes の一括登録</span><span lang="en">Register Pi, DSH and Hermes together</span></h2>
          <p><span lang="ja">次のコマンドで、<code>PATH</code> 上の Pi、DSH、Hermes に Gemini Web を一括登録します。</span><span lang="en">Run the command for your system once. It registers Gemini Web in each of these clients found on <code>PATH</code>.</span></p>
          <dl class="os">
            <div><dt>macOS / Linux</dt><dd><span class="cmd"><code>make install</code></span></dd></div>
            <div><dt>Windows</dt><dd>
              <p class="small"><span lang="ja">Windows でゲートウェイが稼働中の場合は、コマンドをコピーしてからゲートウェイを停止してください。</span><span lang="en">If the gateway is running, copy this command and stop the gateway before running it.</span></p>
              <span class="cmd"><code>node integrations/windows.mjs</code></span>
            </dd></div>
          </dl>
          <p><span lang="ja">登録後にクライアントを再起動してください。</span><span lang="en">Restart the registered clients.</span></p>
        </div>
        <div class="part">
          <h2><span lang="ja">登録不要のクライアント</span><span lang="en">Launch without registration</span></h2>
          <p><span lang="ja">Codex CLI、OpenCode、Mistral Vibe、Aider は個別の登録が不要です。メニューで<a href="#clients">クライアント</a>を選び、表示された起動コマンドを Bridge のフォルダで実行してください。</span><span lang="en">Codex CLI, OpenCode, Mistral Vibe and Aider need no registration. Choose a <a href="#clients">client</a> and run its launch command in the Bridge folder.</span></p>
        </div>
        <div class="part">
          <h2><span lang="ja">Pi、DSH、Hermes を後から追加する場合</span><span lang="en">Adding Pi, DSH or Hermes later</span></h2>
          <p><span lang="ja">macOS と Linux では実行中のタスクが全て完了してから <code>make connect</code> を実行してください。Windows ではゲートウェイを停止してから <code>node integrations/windows.mjs</code> を再実行してください。</span><span lang="en">On macOS and Linux, finish active tasks before running <code>make connect</code>. On Windows, stop the gateway and run <code>node integrations/windows.mjs</code> again.</span></p>
        </div>
      </section>

      <section data-view="account" id="view-account" hidden>
        <div class="head">
          <h1 tabindex="-1"><span lang="ja">アカウント</span><span lang="en">Accounts</span></h1>
          <a data-console="accounts" target="_blank" rel="noopener noreferrer"><span lang="ja">一覧を開く</span><span lang="en">All accounts</span><svg class="icon" aria-hidden="true"><use href="#i-out"/></svg></a>
        </div>
        <div class="account-action">
          <p id="account-state" role="status"></p>
          <a class="import-account" data-console="accounts/import" target="_blank" rel="noopener noreferrer"><span lang="ja">アカウントをインポート</span><span lang="en">Import account</span><svg class="icon" aria-hidden="true"><use href="#i-out"/></svg></a>
        </div>
        <p class="warn" data-for="offline unreachable"><span lang="ja">管理画面を開くには、<a href="#home">接続状況</a>でバックエンドの起動を確認してください。</span><span lang="en">Check the backend on the <a href="#home">Overview</a> page before opening the admin console.</span></p>

        <p id="account-warning" class="warn" hidden><span lang="ja">登録済みのアカウントを利用できません。再インポートの前に、管理画面の<a data-console="accounts" target="_blank" rel="noopener noreferrer">アカウント一覧</a>で状態を確認してください。</span><span lang="en">No registered account is available. Check <a data-console="accounts" target="_blank" rel="noopener noreferrer">account status</a> before importing again.</span></p>
        <h2><span lang="ja">初めてのインポート</span><span lang="en">First import</span></h2>
        <p><span lang="ja">ゲスト用のモデルはアカウント登録なしで利用できます。契約中のプランのモデルを利用するには、管理画面で Google アカウントをインポートしてください。</span><span lang="en">Guest models work without signing in. Import your Google account in the admin console to use models included in your plan.</span></p>
        <ol class="steps">
          <li><span lang="ja">「アカウントをインポート」を押すと、別のタブで管理画面が開きます。</span><span lang="en">Select “Import account” to open the admin console in a new tab.</span></li>
          <li><span lang="ja">管理画面でインポート方法を選び、登録が完了したらこのタブに戻ります。</span><span lang="en">Choose an import method and return to this tab when the import finishes.</span></li>
          <li><span lang="ja">「接続済み」と表示されたら、<a href="#models">モデル一覧</a>を確認して<a href="#clients">クライアント</a>を選びます。</span><span lang="en">Once you see “Connected”, check <a href="#models">Models</a> and choose your <a href="#clients">client</a>.</span></li>
        </ol>
        <p class="note"><span lang="ja">この画面はログイン情報を受け取りません。非公式の連携を利用すると、Google がアカウントの利用を制限する可能性があります。</span><span lang="en">This page never receives your sign-in data. Google may restrict your account for using this unofficial integration.</span></p>
        <div class="part">
          <h2><span lang="ja">更新後のアカウント情報</span><span lang="en">Accounts after an update</span></h2>
          <p><span lang="ja"><code>make update</code> で同梱のバックエンドを更新しても、登録済みのアカウント情報は残ります。ログインの有効期限が切れた場合や認証が取り消された場合は、再ログインが必要です。</span><span lang="en">Updating the bundled backend with <code>make update</code> preserves imported accounts. Sign in again if your session expires or is revoked.</span></p>
        </div>
      </section>


      <section data-view="clients" id="view-clients" hidden>
        <div class="head">
          <h1 id="client-title" tabindex="-1"></h1>
          <a data-console="connect" target="_blank" rel="noopener noreferrer"><span lang="ja">接続設定</span><span lang="en">Connection settings</span><svg class="icon" aria-hidden="true"><use href="#i-out"/></svg></a>
        </div>
        <div class="part">
          <h2><span lang="ja">起動コマンド</span><span lang="en">Launch command</span></h2>
          <p><span lang="ja">Bridge のフォルダで実行してください。選択したモデルと思考レベルは今回の起動に限り適用されます。</span><span lang="en">Run this command in the Bridge folder. The model and thinking level apply to this session only.</span></p>
          <p data-for="offline empty unreachable" class="warn"><span lang="ja">利用可能なモデルがありません。<a href="#home">接続状況を確認</a></span><span lang="en">No models available. <a href="#home">Check connection</a></span></p>
          <p id="launch-settings" class="small" hidden><span lang="ja">接続先やコンテキスト長を変更した場合は、クライアントを起動するターミナルでも <code>GEMINI_WEB_BASE_URL</code> や <code>GEMINI_WEB_CONTEXT_LIMIT</code> を設定してください。</span><span lang="en">For a custom backend or context limit, set <code>GEMINI_WEB_BASE_URL</code> or <code>GEMINI_WEB_CONTEXT_LIMIT</code> in the terminal where you launch the client.</span></p>
          <div class="picks" data-for="ready">
            <label><span lang="ja">モデル</span><span lang="en">Model</span><select id="pick-model"></select></label>
            <label><span lang="ja">思考レベル</span><span lang="en">Thinking level</span><select id="pick-thinking"></select></label>
          </div>
          <span class="cmd" data-for="ready"><code id="run-once">node integrations/gemini-web.mjs</code></span>
          <p class="small" data-pick="dsh"><span lang="ja">DSH をブラウザで操作する場合は、起動コマンドの末尾に <code>--profile web</code> を追加してください。</span><span lang="en">Append <code>--profile web</code> to launch DSH in a browser.</span></p>
          <p class="small" data-pick="hermes"><span lang="ja">Hermes Agent 1.0.8 には、コンテキスト長が 64,000 トークン以上のモデルが必要です。</span><span lang="en">Hermes Agent 1.0.8 requires a context window of at least 64,000 tokens.</span></p>
          <p class="small" data-pick="aider"><span lang="ja">Aider は main、weak、editor の全てに選択したモデルを使用します。</span><span lang="en">Aider uses the selected model for its main, weak and editor roles.</span></p>
        </div>

        <div class="part" data-pick="pi">
          <h2><span lang="ja">Pi でモデルを選択</span><span lang="en">Select a model in Pi</span></h2>
          <ol class="steps">
            <li><span class="cmd"><code>pi</code></span></li>
            <li><span lang="ja">Pi で <code>/model</code> を開き、<code>gemini-web-local</code> のモデルを選択します。思考レベルは <kbd>Shift + Tab</kbd> で切り替えます。</span><span lang="en">Open <code>/model</code> and choose a <code>gemini-web-local</code> model. Press <kbd>Shift + Tab</kbd> to cycle through thinking levels.</span></li>
          </ol>
        </div>
        <div class="part" data-pick="dsh">
          <h2><span lang="ja">DSH でモデルを選択</span><span lang="en">Select a model in DSH</span></h2>
          <ol class="steps">
            <li><span class="cmd"><code>dsh web</code></span></li>
            <li><span lang="ja">DSH の入力欄でモデルメニューを開き、<b>Gemini Web</b> を選択します。</span><span lang="en">Select <b>Gemini Web</b> from the model menu in the DSH input field.</span></li>
          </ol>
        </div>
        <div class="part" data-pick="hermes">
          <h2><span lang="ja">Hermes でモデルを選択</span><span lang="en">Select a model in Hermes</span></h2>
          <ol class="steps">
            <li><span lang="ja">Hermes の初回起動前のみ</span><span lang="en">Before the first launch only</span> <span class="cmd"><code>hermes setup</code></span></li>
            <li><span class="cmd"><code>hermes</code></span></li>
            <li><span lang="ja">起動後に <code>/model</code> を開き、<code>gemini-web</code> を選択します。</span><span lang="en">Open <code>/model</code> and select <code>gemini-web</code>.</span></li>
          </ol>
        </div>
        <div class="part" data-pick="pi dsh hermes">
          <p class="small"><span lang="ja">未登録の場合は<a href="#setup">クライアント一括設定</a>を開いてください。</span><span lang="en">Open <a href="#setup">Client setup</a> to register Gemini Web.</span></p>
        </div>
        <div class="part" data-pick="dsh hermes">
          <h2><span lang="ja">新しいモデルが表示されない場合</span><span lang="en">Missing models</span></h2>
          <p><span lang="ja">実行中のタスクが完了したら、次のコマンドで登録を更新し、クライアントを再起動してください。</span><span lang="en">Finish active tasks, run the command for your system, then restart the client.</span></p>
          <dl class="os">
            <div><dt>macOS · Linux</dt><dd><span class="cmd"><code>make connect</code></span></dd></div>
            <div><dt>Windows</dt><dd><span lang="ja">先にゲートウェイを停止してください。</span><span lang="en">Stop the gateway first.</span> <span class="cmd"><code>node integrations/windows.mjs</code></span></dd></div>
          </dl>
        </div>
        <div class="part" data-pick="codex">
          <h2><span lang="ja">Codex 専用プロファイル</span><span lang="en">Optional Codex profile</span></h2>
          <p><span lang="ja">Codex CLI は専用プロファイルを一度作成すると、通常の設定を変えずに選択したモデルで起動できます。</span><span lang="en">Create the profile once to use your chosen model without changing the default Codex settings.</span></p>
          <ol class="steps" data-for="ready">
            <li><span class="cmd"><code id="run-profile">node integrations/gemini-web.mjs codex-profile --model gemini-auto</code></span></li>
            <li><span class="cmd"><code>codex -p gemini-web</code></span></li>
          </ol>
        </div>
      </section>


      <section id="view-help" data-view="help" hidden>
        <h1 tabindex="-1"><span lang="ja">診断</span><span lang="en">Diagnostics</span></h1>
        <p><span lang="ja">Bridge のフォルダでコマンドを実行してください。</span><span lang="en">Run these commands in the Bridge folder.</span></p>
        <dl class="rows">
          <div class="row">
            <dt><span lang="ja">モデル一覧の差異を確認</span><span lang="en">Compare model lists</span></dt>
            <dd><span class="cmd"><code>node integrations/serve.mjs --doctor</code></span><p><span lang="ja">バックエンド、保存済みの設定、ゲートウェイの各モデル一覧を比較します。診断時に Gemini への生成リクエストは送信しません。</span><span lang="en">Compare models from the backend, saved settings and gateway. This sends no generation request to Gemini.</span></p></dd>
          </div>
          <div class="row">
            <dt><span lang="ja">モデル一覧を更新</span><span lang="en">Refresh models</span></dt>
            <dd><span class="cmd"><code>node integrations/serve.mjs --refresh</code></span><p><span lang="ja">ゲートウェイを停止せずにモデル一覧を再取得します。</span><span lang="en">Fetch the latest model list without stopping the gateway.</span></p></dd>
          </div>
          <div class="row">
            <dt><span lang="ja">エラーと応答時間を確認</span><span lang="en">Inspect errors and latency</span></dt>
            <dd><span class="cmd"><code>node integrations/dashboard.mjs</code></span><p><span lang="ja">ターミナルに処理中のリクエスト、応答時間、トークン数、直近のエラーを表示します。</span><span lang="en">View active requests, response times, token counts and recent errors in the terminal.</span></p></dd>
          </div>
          <div class="row">
            <dt><span lang="ja">更新を確認</span><span lang="en">Check for updates</span></dt>
            <dd>
              <dl class="os">
                <div><dt>macOS · Linux</dt><dd><span class="cmd"><code>make check-update</code></span></dd></div>
                <div><dt>Windows</dt><dd><span class="cmd"><code>node integrations/update.mjs --check</code></span></dd></div>
              </dl>
              <p><span lang="ja">Bridge に更新があるか確認するだけで、インストールは行いません。</span><span lang="en">Check for Bridge updates without installing them.</span></p>
            </dd>
          </div>
          <div class="row">
            <dt><span lang="ja">管理画面を開く</span><span lang="en">Open in admin console</span></dt>
            <dd>
              <ul class="links">
                <li><a data-console="logs" target="_blank" rel="noopener noreferrer"><span lang="ja">ログ</span><span lang="en">Logs</span><svg class="icon"><use href="#i-out"/></svg></a></li>
                <li><a data-console="requests" target="_blank" rel="noopener noreferrer"><span lang="ja">リクエスト</span><span lang="en">Requests</span><svg class="icon"><use href="#i-out"/></svg></a></li>
                <li><a data-console="usage" target="_blank" rel="noopener noreferrer"><span lang="ja">使用量</span><span lang="en">Usage</span><svg class="icon"><use href="#i-out"/></svg></a></li>
                <li><a data-console="settings" target="_blank" rel="noopener noreferrer"><span lang="ja">設定</span><span lang="en">Settings</span><svg class="icon"><use href="#i-out"/></svg></a></li>
              </ul>
              <p class="sr"><span lang="ja">リンクは新しいタブで開きます。</span><span lang="en">Links open in a new tab.</span></p>
            </dd>
          </div>
        </dl>
      </section>
    </main>
  </div>
  <p class="sr" id="copied" role="status"></p>
</body>
</html>
`
