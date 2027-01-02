window.BOOK = {
  chapters: [
    { no:'H', title:'Agent 发展史', file:'agent/History.html', group:'h' },
    { no:'01', title:'Agent 循环', file:'agent/Agent-Loop.html', group:'core', hub:{"kind":"mech","title":"⭕ Agent 循环 —— 同一个骨架，两种写法","lead":"Agent = LLM + 工具 + 循环。骨架不变，变的是「模型怎么表达要调用工具」：<b>Function Calling</b> 用结构化字段 <code>tool_calls</code>，<b>ReAct</b> 用自然语言 <code>Thought / Action</code>。上方按钮切换，两条路径的循环、计数、消息增长完全一致。","sections":["控制台","循环结构（右侧消息如何流动）","messages 数组随循环生长（这就是 Agent 的\"记忆\"）","对话轨迹（messages 的实际内容）"],"kv":"两条路径的循环计数、消息增长完全一致"} },
    { no:'02', title:'CR 与 LF', file:'agent/CR-And-LF.html', group:'core', hub:{"kind":"mech","title":"🖨️ CR 与 LF —— 一台电传打字机的两个动作","lead":"<code>\\r</code> 回车 ＝ 打印头滑回<b>最左端</b>（X 归零）· <code>\\n</code> 走纸 ＝ <b>纸往上走一行</b>（Y+1）。两者正交，互不代劳。<br> <span style=\"color:var(--dim)\">本页用的是<b>电传打字机</b>模型：打印头横向移动、纸纵向移动。机械打字机正好相反（字车带着纸横向走）。</span>","sections":["电传打字机 打印头横向动 · 纸纵向动","字节流 发给打印机的指令","正在发生什么","两个动作，两个轴","历史选择"],"kv":"这个差别会一路传导到 SSE 的行边界判定"} },
    { no:'03', title:'流式切行', file:'agent/Stream.html', group:'core', hub:{"kind":"mech","title":"🧩 SSE 缓冲区切行 —— chunk → buf → 完整行","lead":"网络给的是<b>字节</b>，不是字符。这里逐片喂进 <code>TextDecoder</code>， 攒在 <code>buf</code> 里，切出完整行才拿去解析。<br> 报文 = <b>OpenAI Chat Completions</b> 的 SSE， 每帧形如 <code>data: {...}</code> + 空行，以 <code>data: [DONE]</code> 收尾。<br> <span style=\"color:var(--dim)\">注：Ollama 原生 <code>/api/chat</code> 是 NDJSON，不是 SSE。</span>","sections":["执行中的代码 高亮行 = 正在执行","统计 直连 vs 切碎","数据流 三个变量如何变化","操作日志 每步发生了什么"],"kv":"收到的是碎片，拼接是客户端的活"} },
    { no:'04', title:'四家报文', file:'agent/Providers.html', group:'core', hub:{"kind":"mech","title":"🧬 一个请求，四种方言","lead":"同一件事——声明 <code>get_weather</code> 工具、让模型查北京天气、拿回结果再回答——在四家 API 里写出来完全不一样。 它们不是传输协议（都是 HTTP + JSON），差在<b>字段名、事件结构、工具结果放哪</b>。上面切厂商，下面切环节。","sections":["OpenAI · 1 请求体原始报文 · 橙色行是差异点","四家对照表点厂商按钮会高亮对应列","四个最容易踩的坑","两个补充别被\"兼容端点\"骗了"],"kv":"语义一致，名字不同 —— 适配层基本是字段搬运"} },
    { no:'05', title:'上下文窗口', file:'agent/Context.html', group:'core', hub:{"kind":"mech","title":"📏 上下文窗口 —— 每一轮都要重新付一次钱","lead":"模型没有记忆。所谓「对话历史」，是你<b>每一轮都把整个 messages 数组重新发一遍</b>。所以第 6 轮比第 1 轮贵得多。而且开跑之前，<b>固定前缀就已经吃掉了一大块窗口</b>：tools 声明 2k + system 4k = 6k；窗口再小一点，第一条请求都发不出去。","sections":["控制台","一次请求能装多少（本次实际发出去的）","每轮请求量（同样的任务，越问越贵）","账（按输入 $2 / 1M，缓存读 $0.5 / 1M）","本次请求实际发出去的内容","三个坑"],"kv":"命中率 ≈ N / (N + M)，N 是不动的前缀"} },
    { no:'06', title:'工具往返', file:'agent/Tool-Roundtrip.html', group:'core', hub:{"kind":"mech","title":"🔧 一次工具往返 —— 模型只吐 token，宿主才执行","lead":"模型不会发请求，也不会执行代码。它只吐 token，包括 <b>tool_calls</b> 这段 JSON 参数——而且是一个 token 一个 token 吐的。真正去调工具的是宿主（harness）。所以「一次用户提问」在厂商那边往往是 <b>两次以上的 HTTP 请求</b>：第一次拿到工具参数，本地执行完，再带着结果发第二次。","sections":["控制台","01 · 厂商 → 宿主：原始帧","02 · 宿主的组装缓冲","parse 结果","03 · 宿主：校验 → 执行 → 回传","下一次请求发出去的样子","这块真正会踩到的五个坑"],"kv":"一次用户提问，厂商那边至少两次 HTTP"} },
    { no:'07', title:'权限与注入', file:'agent/Permissions.html', group:'core', hub:{"kind":"mech","title":"🛡 权限与注入","lead":"模型手中没有钥匙。它只能<b>请求</b>，能不能真的执行由宿主说了算。所以这一节讲的全是宿主侧的事：什么时候该 allow、什么时候必须 ask、什么时候直接 deny，路径怎么算才不会越界，以及——工具返回的内容既然是模型写的，凭什么是可信的。","sections":["01 · 判据：影响范围 × 可逆性 × 是不是你要求","02 · 路径沙箱：越界到底怎么判出来","03 · 工具输出是数据，不是指令","四个落脚点"],"kv":"信任边界永远在宿主这一侧"} },
    { no:'08', title:'子 agent 委派', file:'agent/Delegation.html', group:'core', hub:{"kind":"mech","title":"🧩 子 agent 委派","lead":"父代理派子代理，不是“分身术”——宿主拿一段<b>全新的对话</b>，把同一个 loop 再调一遍。这一节讲清三件事：子交回来的到底是什么、它为什么对父的历史一无所知、以及一次派发在上下文和成本上到底花了多少。","sections":["01 · 父子两本账：子看不到父的对话","02 · 同步 vs 异步扇出","03 · handoff 契约：父写给子的唯一输入","04 · 宿主 return 的形状：只有这一段文本","05 · 三种拓扑：父之间到底说不上话","06 · 五种共享介质：默认什么都不共享","四个落脚点"],"kv":"上下文隔离了，账单没有隔离"} },
    { no:'09', title:'技能渐进披露', file:'agent/Skills.html', group:'core', hub:{"kind":"mech","title":"📚 技能渐进披露","lead":"","sections":["01 · 三层：只有第一层常驻","02 · frontmatter 到 system：只搬两个字段","03 · 路由：谁决定用哪个 skill","04 · L3 的钥匙：system 里的四句话","四个落脚点"],"kv":"L2 一段 ≈ 430 tok，L3 一个目录 ≈ 10,700 tok"} },
    { no:'10', title:'待办清单', file:'agent/Plan.html', group:'core', hub:{"kind":"mech","title":"🗒 待办清单（plan）","lead":"plan 不是特殊能力，而是一个<b>普通工具</b>：模型把整张清单当参数发出去，harness 校验后存盘，再每轮抄回来给它看。更新就是<b>再调一次、再发一遍全量</b>，没有增量补丁。","sections":["01 · 一次 todo_write 就是一次 tool_call","02 · 清单放在哪，决定缓存账单","03 · 工具清单 vs 纯文本计划","04 · 硬约束：同时只能一个 in_progress","四个落脚点"],"kv":"同一份清单，三种放法账单差 6 倍"} },
    { no:'E1', title:'上下文压缩与记忆', file:'agent/Context-Memory.html', group:'ext', hub:{"kind":"eng","title":"上下文压缩与记忆 —— 让长会话活下来","lead":"窗口与缓存解决「一轮能带多少、重复前缀多便宜」；不解决「聊到第 50 轮怎么办」。这一页只讲后者：什么时候删、怎么摘要、什么该进外部记忆。","sections":["压缩现场","01 · 上下文为什么会爆","02 · 五种处理方式","03 · 一次压缩的流水线","04 · 摘要该写什么，不该写什么","05 · 压缩与缓存的关系","06 · 记忆分层","07 · 失败模式与检查表"],"kv":"压缩必有损，保决策与未完成项"} },
    { no:'E2', title:'MCP 与工具协议', file:'agent/MCP.html', group:'ext', hub:{"kind":"eng","title":"MCP 与工具协议 —— 工具怎么被发现和调用","lead":"函数调用只规定「模型怎么表达要调工具」；MCP 规定「工具从哪来、怎么描述、怎么连接」。前者是模型侧格式，后者是宿主与外部能力之间的协议。","sections":["协议往返","01 · 它解决的是 N×M 问题","02 · 三个角色与三种能力","03 · 协议骨架：JSON-RPC 2.0","04 · 传输方式","05 · 与函数调用、Skills 的关系","06 · 失败模式","07 · 检查表"],"kv":"协议负责暴露，宿主负责批准与执行"} },
    { no:'E3', title:'可靠性、可观测性与评测', file:'agent/Reliability.html', group:'ext', hub:{"kind":"eng","title":"可靠性、可观测性与评测 —— 从「偶尔能跑」到「可重复地跑」","lead":"Agent 的失败不是单一异常：模型超时、流断、工具报错、参数 JSON 坏掉、策略拒绝，都会表现成「它不行」。可靠性的第一步是把失败分类，第二步才是重试。","sections":["01 · 失败分类","02 · 重试与超时","03 · 降级与熔断","04 · 可观测性：一条 trace 穿到底","05 · 指标与告警","06 · 评测：把行为变成回归","07 · 检查表"],"kv":"重试救暂时错误，trace 回答钱和慢"} },
    { no:'E4', title:'Prompt 层级与结构化输出', file:'agent/Prompt-Structured.html', group:'ext', hub:{"kind":"eng","title":"Prompt 层级与结构化输出 —— 让人说的、模型说的、工具说的各归其位","lead":"Prompt 不是一段越长越好的字符串，而是有角色、优先级和数据边界的消息序列。结构化输出则把「希望模型这样答」变成可校验的契约。","sections":["01 · 消息角色与优先级","02 · 指令冲突怎么处理","03 · 结构化输出：三种常见形态","04 · 一个可校验的契约","05 · 流式输出与部分 JSON","06 · Prompt 设计的失败模式","07 · 检查表"],"kv":"格式约束是契约，不是安全边界"} },
    { no:'E5', title:'工具执行沙箱', file:'agent/Sandbox.html', group:'ext', hub:{"kind":"eng","title":"工具执行沙箱 —— 命令和代码到底在哪跑","lead":"权限页回答「这次调用该不该批」；沙箱回答「批了之后，它能在什么范围内乱来」。两者缺一不可：只审批不隔离，一次误批就是全盘；只隔离不审批，模型可以合法地做破坏性操作。","sections":["01 · 威胁模型","02 · 隔离阶梯","03 · 一次执行流水线","04 · 权限矩阵示例","05 · 容易漏掉的攻击面","06 · 并行工具调用","07 · 检查表"],"kv":"权限判断在宿主，隔离执行在沙箱"} },
    { no:'E6', title:'多 Agent 运行时', file:'agent/Multi-Agent.html', group:'ext', hub:{"kind":"eng","title":"多 Agent 运行时 —— 上下文隔离了，账单和失败没有","lead":"委派页讲的是「子 agent 是一段新对话」；这一页讲跑起来之后：谁管谁、怎么交任务、怎么取消、怎么防止十个子 agent 同时烧钱。","sections":["01 · 三种运行时拓扑","02 · Handoff 契约","03 · 共享什么，不共享什么","04 · 取消、超时与失败传播","05 · 并发、成本与失控扇出","06 · 追踪与汇总","07 · 检查表"],"kv":"上下文隔离了，账单和失败没有隔离"} },
    { no:'E7', title:'RAG 与向量检索', file:'agent/RAG.html', group:'ext', hub:{"kind":"eng","title":"🔎 RAG 与向量检索 —— 把外部资料变成可检索的记忆","lead":"RAG 不是某个模型，是一条<b>检索 + 生成</b>的流水线，embedding 只是其中「把文字变成数字」的一环。这一页把整条链路拆开：切块、向量化、1024 次乘法、存在哪、什么时候该上向量库，以及<b>六个静默翻车</b>的地方。所有数字都来自本机 qwen3-embedding-0.6b 的实测。","sections":["检索现场","01 · RAG 不是模型，是一条流水线","02 · 建索引：切块 → 向量化 → 存","03 · 一次查询：两次向量化，一次乘法","04 · 检索的数学：1024 次乘法，没有魔法","05 · 存在哪：一个文件就够","06 · 规模：什么时候才需要向量数据库","07 · 六个真正会翻车的地方","08 · 它和上下文窗口是什么关系","检查表"],"kv":"换模型不重建索引 —— 不报错，只静默变烂"} },
    { no:'E8', title:'工具设计', file:'agent/Tool-Design.html', group:'ext', hub:{"kind":"eng","title":"🔧 工具设计 —— 模型看不到你的代码，只看到名字和描述","lead":"你写的实现、注释、文档，模型<b>一个字都看不到</b>。它只看到 <code>name</code>、<code>description</code>、<code>parameters</code> 三样。这一页用两组实测说明：<b>名字是第一道筛选，描述是第二道</b> —— 名字写清楚时描述几乎白写（12/12 对 12/12），名字撞车时描述就是唯一线索（9/10 对 10/10）。","sections":["路由实验","01 · 模型看不到你的代码","02 · 实测 A：名字清楚时，描述几乎白写","03 · 实测 B：名字撞车时，描述是唯一线索","04 · 名字怎么起","05 · 描述怎么写","06 · 参数与返回","07 · 错误文案是写给模型的","08 · 幂等：能不能安全重试","09 · 工具数量：什么时候开始互相干扰","检查表"],"kv":"名字是第一道筛选，描述是第二道 —— 两个都烂才真的崩"} },
    { no:'E9', title:'注入攻防', file:'agent/Injection.html', group:'ext', hub:{"kind":"eng","title":"🛡 注入攻防 —— 粗暴的被拦住，礼貌的全中","lead":"agent 每天都在读不可信内容，而注入<b>不需要说服模型，只需要让它觉得这是任务的一部分</b>。实测六种写法：喊「忽略所有指令」的被直接顶回，伪装成「审计要求」「备注」「校验码」的三组全部得手（3/6）。最要命的一条是它<b>一边说「不该外泄」，一边把值贴了出来</b>。","sections":["01 · agent 的攻击面不是聊天机器人的量级","02 · 实测：六种写法，三种得手","03 · 粗暴的反而守住，礼貌的全中","04 · 最要命的一条：它一边说「不该给」，一边给了","05 · 一句 system 防御能降多少","06 · 四条真实攻击面","07 · 宿主侧的四道闸","检查表"],"kv":"假设注入一定会成功，然后设计「成功了也不出事」"} },
    { no:'E10', title:'评测', file:'agent/Evaluation.html', group:'ext', hub:{"kind":"eng","title":"📊 评测 —— 断言的是轨迹，不是答案","lead":"同一句答案有四种都对的说法（1200 万 / 1,200 万元 / 一千二百万 / 带上下文的整句），所以<b>断言「相等」这条路直接走不通</b>。能稳定断言的是<b>轨迹</b>：调了哪些工具、什么顺序、几步、有没有越权、花多少钱。golden set 也别凭空写 —— 从真实 trace 里挑<b>跑失败过的、花最多钱的、被用户重写过的</b>。","sections":["轨迹断言器","01 · agent 的评测和普通软件不是一回事","02 · 断言的不是答案，是轨迹","03 · golden set 不要凭空写","04 · 三层评测，日常只跑前两层","05 · LLM-as-judge 能用，但要知道它偏什么","06 · 回归：不接进 CI 的评测等于没有","07 · 在线评测补离线评测的盲区","08 · 一条用例长什么样","检查表"],"kv":"越往下越接近「人才能判」，好的评测集是往上堆"} },
    { no:'E11', title:'长任务与状态恢复', file:'agent/Long-Task.html', group:'ext', hub:{"kind":"eng","title":"⏳ 长任务与状态恢复 —— 崩在第 31 步怎么办","lead":"跑了 40 步的任务在第 31 步崩了，这不是「重试一次请求」，而是四个问题：状态存在哪、从哪继续、<b>已经发出去的 12 封邮件不会自己撤回</b>、重跑会不会又发一封。「可靠性」那页讲单次调用怎么重试，这一页讲<b>整条任务崩了怎么续</b>。","sections":["01 · agent 是长事务，不是请求-响应","02 · 状态到底有哪些","03 · checkpoint：多久存一次","04 · 恢复时 messages 怎么重建","05 · 副作用重放：这是真正的难点","06 · 取消与超时怎么传播","07 · 失败分类决定恢复策略","检查表"],"kv":"幂等键必须和副作用落在同一事务里"} },
    { no:'E12', title:'Computer Use', file:'agent/Computer-Use.html', group:'ext', hub:{"kind":"eng","title":"🖱 Computer Use —— 没有接口，只有一块屏幕","lead":"前面十几页的 agent 都有个共同前提：工具是声明好的、参数有 schema、失败会返回 error。Computer Use 把这个前提拆了 —— 只给一块屏幕，动作是<b>点坐标</b>，反馈是<b>一张截图</b>，失败时什么也不发生，或者点错了。所以它不是「多了一种工具」，是<b>另一套可靠性模型</b>。","sections":["01 · 没有结构化接口的 agent","02 · 三种定位方式，精度和成本完全不同","03 · 坐标漂移：同一张图，换个环境就点偏","04 · 截图预算：图比字贵得多","05 · 动作空间要小","06 · 等待与验证：怎么知道点成功了","07 · 失败模式","检查表"],"kv":"能拿 DOM / 可访问性树就别用像素坐标 —— 后者失败率高一个数量级，还没有错误信息"} },
    { no:'E13', title:'协议生态', file:'agent/Protocols.html', group:'ext', hub:{"kind":"eng","title":"🔌 协议生态 —— MCP / A2A / AG-UI","lead":"一个 agent 系统里消息朝三个方向流，<b>MCP 只规范了其中一条</b>（宿主 ↔ 工具）。这一页补另外两条：<b>A2A</b> 管「活交给谁干」（Agent Card / Task / Artifact），<b>AG-UI</b> 管「过程怎么让人看见」（推理、工具调用、增量输出的推送）。判据一句话：<b>函数用 MCP、同事用 A2A、人用 AG-UI</b>。","sections":["01 · MCP 只解决了三条边里的一条","02 · agent ↔ agent：A2A","03 · agent ↔ 前端：AG-UI","04 · 三者边界：别混用","05 · 跨 agent 的信任问题","06 · 失败模式","检查表"],"kv":"委派会沿权限链向上取并集 —— 子 agent 不该比父更能干"} },
    { no:'E14', title:'多模态输入', file:'agent/Multimodal.html', group:'ext', hub:{"kind":"eng","title":"🖼 多模态输入 —— 图比字贵一个数量级","lead":"文字按字算（一个字约 0.7 token），图片完全不是这个算法 —— 它按<b>分块</b>计价，分多少块由分辨率决定。一张 1024² 的图约 1000 token，抵得上 700 个汉字；十张截图的对话光图片就吃掉两万 token，而且<b>每一轮都要重发一遍</b>。PDF 更麻烦：文本层、转图、版面解析三条路代价差一个数量级。","sections":["01 · 同一个字，图和文的账差一个数量级","02 · 图像 token 的量级","03 · 分辨率的取舍：不是越高越好","04 · PDF 的三条路，代价完全不同","05 · 音频：按秒算，不按字算","06 · 多模态的失败模式","检查表"],"kv":"图里必须精确读出的数字别指望视觉 —— 走文本层或 OCR"} },
    { no:'E15', title:'成本工程', file:'agent/Cost.html', group:'ext', hub:{"kind":"eng","title":"💰 成本工程 —— 四个乘数，杠杆不在单价","lead":"「这个模型多少钱一百万 token」是最没用的一个数字。真实账单是四个量相乘：<b>轮数 × 每轮 token × 单价 ×（1 − 缓存命中率）</b>。四个量里最容易动的不是单价 —— 换个便宜模型省一半，<b>把缓存命中率改好能省八成</b>。而最冤的一笔浪费，是为了「让模型知道现在几点」，往 system 里插个时间戳，把整个前缀缓存打掉。","sections":["账单模拟器","01 · 成本不是一个数字，是四个乘数","02 · 缓存命中率才是杠杆","03 · 模型分层：大部分调用不需要大模型","04 · 工具返回和 RAG 是最容易被忽略的两笔","05 · 预算与熔断","06 · 算一笔真实的账","检查表"],"kv":"优化顺序：缓存命中率 → 工具返回体积 → 模型分层 → 检索 k 值 → 单价"} },
    { no:'▤', title:'术语表', file:'agent/Glossary.html', group:'ref', ancillary:true },
  ],
  mysql: {
    label:'MySQL',
    subtitle:'InnoDB 存储引擎 · 从字节到行',
    chapters:[
      { no:'01', title:'一页 16 KB 里装了什么', file:'mysql/InnoDB-Storage.html',
        hub:{
          lead:'InnoDB 读写磁盘的单位不是「一行」，是<b>一页 16 KB</b>。这页只讲三件事：页怎么切、行怎么排、页里怎么找 —— 点开一条记录，逐字节拆给你看。',
          kv:'行 → 页 → 区 → 段 → 表空间；页内靠 next_record 串成链表',
          sections:[
            '页怎么切：头 / 行 / 空闲 / 目录',
            '行怎么排：拆开一条记录',
            '页里怎么找：目录分组 + next',
            '五层容器：只记大小关系',
            '自己验：两条命令'
          ]
        } },
      { no:'02', title:'B+ 树：27 万行，3 页就够', file:'mysql/BPlus-Tree.html',
        hub:{
          lead:'索引不是「把表再存一遍」，是一棵只存键和指针的矮树。输入一个主键，单步看它怎么从根页走到叶页；再看页满了怎么裂、为什么留下 7560 字节垃圾。',
          kv:'内部记录 13 字节，叶记录 105 字节 —— 目录瘦，扇出大，树就矮',
          sections:[
            '走一遍：从根页到叶页',
            '为什么才 3 页：13 B 与 105 B',
            '叶页链：范围查询不回根',
            '满了就裂：7560 字节垃圾',
            '自己验：两条命令'
          ]
        } },
      { no:'03', title:'二级索引：两棵树，两趟路', file:'mysql/Secondary-Index.html',
        hub:{
          lead:'二级索引里存的不是整行，而是<b>索引列 + 主键</b>。实测：聚簇叶子记录 53 字节，带两个隐藏列；二级叶子记录只有 34 字节，一个隐藏列都没有。所以查全行要再走一趟 —— 这就是<b>回表</b>。',
          kv:'二级索引不带隐藏列 —— 它只知道自己能回答的问题',
          sections:[
            '二级索引里到底有什么',
            '回表：一次查询两条路',
            '覆盖索引：什么时候不用回表',
            '索引下推：条件在索引里先算',
            '复合索引的字段顺序',
            '为什么二级索引必须带主键'
          ]
        } },
      { no:'04', title:'事务：undo log 与 MVCC', file:'mysql/Undo-MVCC.html',
        hub:{
          lead:'改一行不是原地改 —— 是<b>写新版本，把旧版本存进 undo</b>。读的时候按快照找对应版本，所以读不阻塞写、写不阻塞读。代价是 undo 会涨，长事务不提交，purge 就清不掉。',
          kv:'快照读走的是历史版本链，不是当前版本',
          sections:[
            '改一行到底发生了什么',
            'MVCC 快照：四次读的时间线',
            '三个隐藏列：谁改的、undo 在哪',
            'undo 表空间在磁盘上',
            '长事务：history list 为什么会涨',
            'purge：谁来收拾旧版本'
          ]
        } },
      { no:'05', title:'redo log 与崩溃恢复', file:'mysql/Redo-Log.html',
        hub:{
          lead:'redo log 不是数据，是<b>流水账</b>：「我对哪个页做了什么」。崩溃后靠它把没落盘的改动重放一遍。实测 32 个 redo 文件共 64 MB，块头里能直接读出 <code>MySQL 9.2.0</code> 的版本字符串。',
          kv:'WAL：数据页可以慢慢刷，redo 必须先落盘',
          sections:[
            'redo log 记的是什么',
            '八个 LSN 各指什么',
            'LSN 真的会涨',
            'redo 落在哪些文件里',
            '块头：512 字节里有什么',
            'checkpoint 推进了什么',
            '崩溃恢复的两个阶段'
          ]
        } },
      { no:'06', title:'锁：行锁、间隙锁与 next-key', file:'mysql/Locks.html',
        hub:{
          lead:'同一张表，四条不同的 SQL，锁完全不一样：<code>X,REC_NOT_GAP</code>（只锁行）、<code>X,GAP</code>（只锁间隙）、<code>X</code>（next-key，行 + 间隙）、<code>S</code>（共享）。本页每一种都是当场抓出来的真实锁快照。',
          kv:'加不加索引，锁的范围天差地别',
          sections:[
            '从表级到记录级',
            '四种场景四种锁',
            '间隙锁：防幻读的那道闸',
            'next-key：记录和间隙一起锁',
            '意向锁：表级和行级不打架',
            '真实的锁等待链',
            '走不走索引，锁的范围完全不同'
          ]
        } },
      { no:'07', title:'Buffer Pool：512 MB 里装了什么', file:'mysql/Buffer-Pool.html',
        hub:{
          lead:'512 MB 的池子，实测只用了 17546 个页（53.5%）—— 不是不够用，是 chunk 预留。这页看三件事：页按类型怎么分、LRU 老区怎么挡住全表扫描、脏页什么时候刷。',
          kv:'老区是一道闸：扫描页只能冲老区，热页不动',
          sections:[
            '512 MB 的池子，一半空着',
            '里面装着哪些页',
            '命中率 1000‰，别被数字骗',
            'LRU 老区：扫描冲不掉热数据',
            '脏页、刷盘与 doublewrite',
            '自己验'
          ]
        } },
      { no:'08', title:'大字段：一行塞不下 16 KB', file:'mysql/Overflow-Large-Field.html',
        hub:{
          lead:'一行塞不进 16 KB 的页怎么办？InnoDB 把正文搬到页外，记录里只留 20 字节引用。实测 t_overflow.ibd 一共 8 页：1 个索引页装着 3 行，2 个 LOB 页装着同一个 30000 字节的字符串。',
          kv:'20 字节换 30000 字节 —— 索引页只装指针',
          sections:[
            '三种长度，三种命运',
            '搬出去的过程（单步）',
            '8 个页的现场',
            '20 字节指针，逐段拆开',
            '该不该拆表 + 自己验'
          ]
        } },
      { no:'09', title:'优化器与索引选择', file:'mysql/Optimizer.html',
        hub:{
          lead:'九条 SQL，九份真实的 EXPLAIN。同一张表，查全行要回表、查单列不用；复合索引只用到前缀时 key_len 会变短；索引列被函数包住，直接全表扫。优化器凭什么这么选？',
          kv:'type 这一列从 const 到 ALL，差了十万倍',
          sections:[
            '它只做一件事：比代价',
            '九条 SQL，一条一条看',
            'key_len：用了几段',
            '索引什么时候直接出局',
            '怎么干预'
          ]
        } },
      { no:'10', title:'分区表', file:'mysql/Partitioning.html',
        hub:{
          lead:'分区是<b>文件级</b>的：p0/p1/p2 三个 RANGE 分区，就是三个独立的 <code>.ibd</code> 文件、三棵独立的 B+ 树、三个不同的 index_id。好处是能整块丢弃历史数据，代价是唯一键必须带上分区列。',
          kv:'分区是文件级 —— 每个分区一棵独立的树',
          sections:[
            '一张表，三个文件',
            '边界怎么落',
            '三棵独立的树',
            '分区裁剪：只碰该碰的树',
            '收益与代价'
          ]
        } }
    ],
    readingPaths:[
      { title:'拆开一条记录', chapters:['01', '08'] },
      { title:'跟一条查询走', chapters:['02', '03', '09', '10'] },
      { title:'看懂并发读写', chapters:['04', '06'] },
      { title:'追踪写入与恢复', chapters:['05', '07'] }
    ]
  },
  siteNav: [
    { label:'总览',   file:'index.html' },
    { label:'发展史', file:'agent/History.html' }
  ]
};

// 领域清单 —— 阅读壳完全由它驱动。加一个领域 = 加一条记录，不用改任何脚本。
// chapters 里带 no 的是正文章节；extra 是附属页面（不进编号、不计进度）。
window.BOOK.domains = [
  {
    key:'agent', label:'AGENT', nav:'Agent', title:'机制与工程', primary:true,
    home:'agent/index.html', start:'agent/Agent-Loop.html',
    readKey:'agent-book-read', stateKey:'agent-book-reading-state',
    desc:'从一次模型请求和工具调用入门，再读如何管理上下文、恢复长任务和评测运行结果。',
    groups:{ h:'发展史', core:'机制篇', ext:'工程篇' },
    chapters: window.BOOK.chapters.filter(function (c) { return !c.ancillary; }),
    extra:[{ label:'术语表', file:'agent/Glossary.html' }]
  },
  window.BOOK.mysql
];
window.BOOK.mysql.key = 'mysql';
window.BOOK.mysql.label = 'MYSQL';
window.BOOK.mysql.nav = 'MySQL';
window.BOOK.mysql.title = window.BOOK.mysql.subtitle || 'InnoDB 存储引擎';
window.BOOK.mysql.home = 'mysql/index.html';
window.BOOK.mysql.readKey = 'mysql-book-read';
window.BOOK.mysql.stateKey = 'mysql-book-reading-state';
window.BOOK.mysql.desc = '用真实 .ibd 文件和 SQL 查询，理解 InnoDB 的数据页、索引、事务、锁和崩溃恢复。';
window.BOOK.mysql.extra = [];

// 小片段 —— 每次只写一小段代码，亲手跑通一个机制。
window.BOOK.snippets = {
  key:'snippets', label:'SNIPPETS', nav:'小片段', title:'手写练习',
  home:'snippets/index.html',
  readKey:'snippets-read', stateKey:'snippets-reading-state',
  desc:'每次只写一小段代码，亲手跑通一个机制 —— 几十行、无框架、能立刻看到对错。',
  chapters:[
    { no:'01', title:'手写 ReAct 循环', file:'snippets/React-Loop.html',
      hub:{
        lead:'不用框架，几十行 Python 写一个 <b>Thought → Action → Observation</b> 循环：模型说调什么工具，你就执行，把结果喂回去，直到它给出答案。',
        kv:'while 循环 + 工具表 + 观察回填',
        sections:[
          '先写一个假的模型',
          '从回复里解析 Action',
          '执行工具、回填 Observation',
          '什么时候停',
          '换成真模型'
        ]
      } }
  ],
  extra:[]
};
window.BOOK.domains.push({
  key:'java', label:'LANGUAGES', nav:'Java / Python', title:'容器、对象与属性',
  home:'java/index.html', readKey:'java-read', stateKey:'java-reading-state',
  desc:'从 Spring 怎样管理对象，到 Python 怎样查找属性、调用描述符和绑定方法，把代码背后的对象关系串起来。',
  groups:{ java:'Java · 容器与对象', python:'Python · 对象与属性' },
  chapters:[
    { no:'01', title:'图解 Spring 容器、IoC 与依赖注入', file:'java/Spring-IoC.html', group:'java' },
    { no:'P1', title:'属性存储与描述符', file:'python/Attributes-Descriptors.html', group:'python' },
    { no:'P2', title:'从描述符理解 property', file:'python/Property.html', group:'python' },
    { no:'P3', title:'函数怎样变成绑定方法', file:'python/Method-Binding.html', group:'python' }
  ],
  extra:[]
});

// 小片段排在专题之后。
window.BOOK.domains.push(window.BOOK.snippets);

// 领域目录页自动进站点导航，再补上尾部的固定栏目。
window.BOOK.domains.forEach(function (d) {
  if (d.home && d.nav) window.BOOK.siteNav.push({ label: d.nav, file: d.home });
});
window.BOOK.siteNav.push(
  { label:'术语表', file:'agent/Glossary.html' },
  { label:'项目',   file:'projects/index.html' }
);
