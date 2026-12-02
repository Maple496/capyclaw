/* __FW_LEGACY_COMPAT__ 1 —— legacy 兼容装载层（机械包装）。
 * 原作品代码原样内联于标记区（未改动一字节）；旧运行合同由本层适配为
 * 通用入口声明（mount/destroy 生命周期，恰一次）。生成器 =
 * scripts/legacy_stage_compat.py（幂等重生成，勿手改）。
 * 注：本注释禁出现入口调用字面量（服务端合同按文本计数）。 */
Work.register((function () {
    var mat = null;
    var MaterialRender = { register: function (d) { if (mat === null) mat = d; } };

/* ==== 原作品代码开始（原样内联，勿改动） ==== */
/* ==== 内嵌引用开始 WORKS-2171@31 ==== */

/**
 * 图谱运行时模组（graph-engine）：知识图谱（N 编号）复合脚本的渲染核。
 *
 * 图谱作品发布时由 embed_graph_code 把「本模组代码 + 样式素材(V)代码 +
 * __GRAPH_DECL__ 声明（含内联 kg 数据快照）」拼成一份标准素材形状的复合
 * .js，尾行 `MaterialRender.register(window.GraphRuntime.buildGraphDef(
 * __GRAPH_DECL__, MaterialRender.latest()))` 注册图谱 def——详情顶图
 * MaterialStage 直渲静态帧、点击进 Palette 画板。
 *
 * def.graph 是宿主通信面（Palette graph 模式）：refs（kg 节点编号原样）、
 * edges、setMeta(map)（宿主批量解析可见节点后回灌 {ref:{id,type,kind,name}}）、
 * setHover(ref)、setFocus(ref)/getFocus()（点星球 = 自动驾驶着陆，白双环 =
 * 着陆信标；null = 取消自动驾驶原地悬停）、dolly(factor)（油门：factor<1
 * 加速 / >1 减速，推力沿机头、动量滑行）、resetDistance()（全停悬停）、
 * setLook(look)/getLook()（自由视：绕相机局部轴转头，飞船不动；宿主按住
 * 空格拖动时累积，松手缓动归 0）、cameraMoving()（飞船在动？宿主据此驱动
 * 重绘）、getShip()（调试/宿主读取：位置/姿态/速度/油门/着陆态）、
 * pick(lx,ly)（射线-球求交拾取，返回命中的 ref）、setDecorations(v)
 * （连线+名称开关）。本模组只做纯计算与渲染（闭包状态），不监听事件、不碰
 * DOM——素材纯渲染铁律。
 *
 * ===== 空间引擎（v12，数学规则集）=====
 * 本模组是一台微型空间引擎：世界、相机、投影、实体、绘制全部由以下规则
 * 推导，**不按行为列举特例**，也不做 3D 近似模拟——新增交互只改「飞船
 * 参数怎么动」，永远不改「世界怎么画」。
 *
 * R1 世界：节点 = 球 (p_i, R_i)；R_i = base · f(度数)，f = 0.75 + 0.45√d
 *    （单调凸、平方根节流、钳 [0.75, 2.4]）；边 = 球心连线段。布局 = seeded
 *    力导向 + 确定性防重叠松弛（按 R_i 推开、收边进 0.56 球），同声明恒同布局。
 * R2 相机（v13，真 3D 视锥）：相机 = 位置 C + 正交单位基 (r̂ 右, û 上,
 *    f̂ 前) + 焦距 K 的**真实针孔相机**——视图变换 q = (d·r̂, d·û, d·f̂)
 *    （d = p − C），屏坐标 = (cx + K·q.x/q.z, cy − K·q.y/q.z)，深度 = q.z，
 *    q.z ≤ near 平面剔除。机位 = 飞船后方**固定臂长**追尾位（沿机腹轴略
 *    抬高）；state.look = 环绕角（宿主拖动累积、松手缓动归 0）：look ≠ 0
 *    时相机绕飞船公转、始终 look-at 飞船中心——**拖动只动镜头，与飞船
 *    姿态完全解耦**（用户裁定：拖动绝不带着飞船转）。SpringArm 防穿
 *    （Godot 语义）：星球挡在飞船与机位之间时沿臂截短到交点前 ε。
 * R3 投影（唯一公式）：同 R2 视锥，所有绘制（节点/连线/标签/飞船）共享
 *    同一台相机、同一个投影。拾取 = **射线-球求交**（过像素的反投影射线
 *    与节点球联立二次方程，取最近正根）——真 3D 拾取，不是屏幕圆距离。
 * R4 星球即实体（v16）：**实体模型**——星球 = 质量无限大的静态实体
 *    （坐标恒不被任何碰撞改变；r = 布局半径 + 船体半径的球体体积），
 *    飞船 = 动态实体（自身体积 = 碰撞球）。两者相互作用 = **扫掠球体
 *    碰撞**（prev→new 线段与球最早交点处停靠，大步长不穿透）：碰撞
 *    按恢复系数反弹（法向 ×0.35 反向、切向 ×0.85）——**改变飞船运动
 *    方向**，星球纹丝不动。相机经 SpringArm 永不被星球遮挡。
 * R5 剔除（唯一规则）：q.z ≤ near（相机平面身后/近平面前）→ 不画。
 * R6 绘制：画家排序按 q.z 远→近；背景（background_ref，v6）= 无穷远环境，
 *    只随视角转不随 dist 缩放；标签跟随透视如实缩放（内容恒定）；
 *    setDecorations(false) = 连线+名称整层不画。
 * R7 景深（v9）：焦点面 = 相机到焦点星球（无焦点 = 世界原点）的距离
 *    focusD（你看哪哪清楚）；离焦按焦距比例归一（blurPx = min(6, |distCam −
 *    focusD| / max(0.35, focusD·0.22) · 4)，焦点越近景深窗越窄——摄影式）
 *    → 降采样模糊阶梯（÷1/2/4/8 四档）。实现：共享方向图谱（R8）的档位
 *    副本一次性生成；直渲 tier 走共享 scratch 缩尺寸渲染再双线性放大——
 *    逐节点至多 1 次贴图源 drawImage + 1 次放大。背景无穷远恒清晰（星点
 *    集焦语义）；标签/连线不模糊（远感由深度明暗承担）。
 * R8 节点世界定向（v10）：节点不是 billboard——每节点有确定性固定朝向
 *    （nodeSpin(ref) 哈希，布局恒定）。每帧由相机世界位置与各节点世界坐标
 *    求视线方向，逆旋进节点局部框架，按样式素材的取景约定解出 {pitch, yaw}
 *    交给 styleDef.render——从星球北极掠过就真的连续看到：正面 → 北极 →
 *    背面。明暗用世界同一光源（旋进各节点局部框架经 orbit.light 传给样式，
 *    样式缺省回退自带常量）。两档实现：小图（≤24 节点）逐节点裁剪圆直渲
 *    （连续无跳变，无头环境亦走此档）；大图共享**方向图谱**（7×12 经纬格
 *    渲染一次缓存，节点按局部视角取最近格 drawImage，格距 30° 在密集小
 *    节点上无感）+ R7 档位副本。
 * R9 飞船与着陆（v16，Outer Wilds 式）：飞船 = 刚体——位置 S（动量速度
 *    向量 v⃗）+ 全 3D 姿态正交基（右/上/前，Rodrigues 轴角刚性旋转 +
 *    Gram-Schmidt 再正交化，无 yaw/pitch 参数化、无万向锁）。世界有
 *    **行星重力**（最近星球 4R 内 g = G_SURF·R²/d² 指向星心，悬停需
 *    ~0.3 油门，域外深空无重力）。**输入语义
 *    （用户裁定）：拖动 = 只动镜头（环绕飞船公转，R2），绝不带着飞船转；
 *    **着陆不是动作而是触地的自然涌现**（v18）：体积碰撞产生后——
 *    轻触（<0.3）粘住停驻（地面支撑抵消重力 + 摩擦止滑），重撞按恢复
 *    系数弹开；贴面且低速 = 「在星球上」（HUD/停机坪相机随之），
 *    推力沿机头大过重力即自然离开，没有任何落地动作/姿态快照/阈值
 *    判定；自动驾驶只是把你送过去，触地一刻使命完成自动解除；
 *    dolly = 油门；resetDistance = 自动驾驶回母星（最大星球）；
 *    匹配速度 = 对焦点星球相对静止（OW 精髓）。
 *    飞船本体 = **真 3D 网格**（V2277《图谱飞船·低多边形战机》，
 *    Outer Wilds 哈斯人式方舱 + 橙纹 + 座舱罩 + 三条着陆腿）：模型 →
 *    世界 → 相机 → 屏幕全管线，背面剔除 + 画家序 + 局部系平光着色 +
 *    跨星球遮挡判定。
 *
 * def.graph 宿主通信面（Palette graph 模式）：refs/edges/setMeta/setHover/
 * setFocus/getFocus/dolly(factor)（油门）/resetDistance()（全停悬停）/
 * setLook(look)/getLook()（环绕角：宿主拖动累积、松手缓动归 0 = 回追尾位）/
 * cameraMoving()（飞船在动？）/getShip()/getNodes()（调试读取面）/pick(lx,ly)
 * （射线-球求交拾取）/setDecorations(v)。本模组只做纯计算与渲染（闭包状态），
 * 不监听事件、不碰 DOM（离屏样式位图除外），不排定时器——素材纯渲染铁律。
 *
 * 历史行为版本：v2 3D 视角 / v5 真 3D 节点 / v6 环境背景 / v7 连续相机与
 * 装饰开关 / v8 度数体积·防重叠·共享样式 / v8.1 距离滑行·方位变体（以上
 * 全部收敛进规则集，v8.3 内壳方案已废弃）/ v9 景深阶梯（R7）/ v10 节点
 * 世界定向（R8，取代 billboard 方位变体）/ v12 真 3D 主视角（R2/R3/R4/R9
 * 重写：针孔相机 + 刚体飞船追尾 + 实体星球碰撞/射线拾取/着陆，锚点补间、
 * 距离滑行、近距溶解整体退役）/ v13 相机-飞船解耦（拖动 = 环绕镜头
 * look-at 飞船，飞船转向只归自动驾驶；SpringArm 臂长截断防穿）+
 * 飞船真 3D 网格（放样机身/双面翼鳍全管线渲染，取代 HUD 贴片）。
 *
 * 布局 = seeded 确定性力导向（mulberry32 PRNG，n² 斥力 + 边弹簧 + 向心
 * 重力，约 200 次迭代后归一化到单位球内），同声明恒同布局；惰性算一次缓存。
 *
 * @module graph-runtime
 * @caps graph-engine
 */
(function () {
    'use strict';

    function __graphRng(seed) {
        var s = (seed | 0) || 1;
        return function () {
            s = (s + 0x6D2B79F5) | 0;
            var t = Math.imul(s ^ (s >>> 15), 1 | s);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function __graphComputeLayout(n, pairs, seed) {
        if (!n) { return []; }
        if (n === 1) { return [{ x: 0, y: 0, z: 0 }]; }
        var rng = __graphRng(seed);
        // 初始：黄金角散布在单位球 + 抖动（确定性）
        var pts = [];
        var GA = 2.399963229728653;
        for (var i = 0; i < n; i++) {
            var y = 1 - 2 * (i + 0.5) / n;
            var r = Math.sqrt(Math.max(0, 1 - y * y));
            var th = i * GA + (rng() - 0.5) * 0.4;
            var rr = 0.72 + 0.28 * rng();
            pts.push({ x: Math.cos(th) * r * rr, y: y * rr, z: Math.sin(th) * r * rr });
        }
        var vx = [], vy = [], vz = [];
        for (var z0 = 0; z0 < n; z0++) { vx.push(0); vy.push(0); vz.push(0); }
        for (var it = 0; it < 200; it++) {
            var fx = [], fy = [], fz = [];
            for (var a0 = 0; a0 < n; a0++) { fx.push(0); fy.push(0); fz.push(0); }
            for (var p = 0; p < n; p++) {
                for (var q = p + 1; q < n; q++) {
                    var dx = pts[q].x - pts[p].x, dy = pts[q].y - pts[p].y,
                        dz = pts[q].z - pts[p].z;
                    var d2 = dx * dx + dy * dy + dz * dz + 0.01;
                    var d = Math.sqrt(d2);
                    var f = 0.06 / d2;
                    var ux = dx / d, uy = dy / d, uz = dz / d;
                    fx[p] -= ux * f; fy[p] -= uy * f; fz[p] -= uz * f;
                    fx[q] += ux * f; fy[q] += uy * f; fz[q] += uz * f;
                }
            }
            for (var e = 0; e < pairs.length; e++) {
                var a1 = pairs[e][0], b1 = pairs[e][1];
                var ex = pts[b1].x - pts[a1].x, ey = pts[b1].y - pts[a1].y,
                    ez = pts[b1].z - pts[a1].z;
                var ed = Math.sqrt(ex * ex + ey * ey + ez * ez + 0.01);
                var ef = (ed - 0.55) * 0.08;
                var eu = [ex / ed, ey / ed, ez / ed];
                fx[a1] += eu[0] * ef; fy[a1] += eu[1] * ef; fz[a1] += eu[2] * ef;
                fx[b1] -= eu[0] * ef; fy[b1] -= eu[1] * ef; fz[b1] -= eu[2] * ef;
            }
            for (var k = 0; k < n; k++) {
                fx[k] -= pts[k].x * 0.012;
                fy[k] -= pts[k].y * 0.012;
                fz[k] -= pts[k].z * 0.012;
                vx[k] = (vx[k] + fx[k]) * 0.85;
                vy[k] = (vy[k] + fy[k]) * 0.85;
                vz[k] = (vz[k] + fz[k]) * 0.85;
                pts[k].x += Math.max(-0.06, Math.min(0.06, vx[k]));
                pts[k].y += Math.max(-0.06, Math.min(0.06, vy[k]));
                pts[k].z += Math.max(-0.06, Math.min(0.06, vz[k]));
            }
        }
        var m = 0.0001;
        for (var k2 = 0; k2 < n; k2++) {
            m = Math.max(m, Math.abs(pts[k2].x), Math.abs(pts[k2].y),
                         Math.abs(pts[k2].z));
        }
        for (var k3 = 0; k3 < n; k3++) {
            pts[k3].x /= m; pts[k3].y /= m; pts[k3].z /= m;
        }
        return pts;
    }

    function __graphNodeHue(ref) {
        var h = 0;
        for (var i = 0; i < ref.length; i++) {
            h = (h * 31 + ref.charCodeAt(i)) % 360;
        }
        return h;
    }

    /* 节点球面取景约定（与样式素材 render 的 rotY/rotX 同族旋转，
       仅供 nodeLocalDir 的逆旋数学参照；运行时本体用 v3 向量工具） */

    function buildGraphDef(decl, styleDef, bgDef) {
        decl = decl || {};
        var kg = decl.kg || {};
        var nodes = kg.nodes || [];
        var edges = kg.edges || [];
        var width = 1024, height = 768;
        var refs = [];
        var seen = {};
        for (var i = 0; i < nodes.length; i++) {
            var r = nodes[i] && nodes[i].ref ? String(nodes[i].ref) : '';
            if (r && !seen[r]) { seen[r] = 1; refs.push(r); }
        }
        var baseRadius = refs.length > 120 ? 16 : 26;
        var DEFAULT_DISTANCE = 3.4;   // 焦距标定基准（出生机位/标签字号归一）
        var NEAR = 0.02, DEPTH_FLOOR = 0.02;   // 近平面（数值护栏，非行为闸）
        var state = { meta: {}, hover: null, focus: null, pos: null,
                      look: { x: 0, y: 0 }, decor: true,
                      focusD: DEFAULT_DISTANCE, camW: null, basis: null };

        /* 度数体积（v8）：节点关联边数越多体积越大（枢纽醒目、叶子收敛），
           sizeFactor 单调凸增、平方根节流防大度独占画面。全图共用同一套
           sizeFactor→半径映射，节点视觉差异只来自度数与透视。 */
        var degree = {};
        for (var d0 = 0; d0 < edges.length; d0++) {
            var ed0 = edges[d0];
            if (!ed0) { continue; }
            if (seen[ed0.from]) { degree[ed0.from] = (degree[ed0.from] || 0) + 1; }
            if (seen[ed0.to]) { degree[ed0.to] = (degree[ed0.to] || 0) + 1; }
        }
        function sizeFactor(ref) {
            var d = degree[ref] || 0;
            return Math.max(0.75, Math.min(2.4, 0.75 + 0.45 * Math.sqrt(d)));
        }
        var lradMap = {};   // ref → 布局单位球半径（positions() 填充，穿越判定用）

        function positions() {
            if (state.pos) { return state.pos; }
            var index = {};
            for (var i2 = 0; i2 < refs.length; i2++) { index[refs[i2]] = i2; }
            var pairs = [];
            for (var e = 0; e < edges.length; e++) {
                var ed = edges[e];
                if (!ed) { continue; }
                var a = index[ed.from], b = index[ed.to];
                if (a == null || b == null) { continue; }
                pairs.push([a, b]);
            }
            var seed = 7;
            try { seed = ((decl.layout && decl.layout.seed) | 0) || 7; } catch (err) { /* 声明畸形回落 */ }
            var pts = __graphComputeLayout(refs.length, pairs, seed);
            /* 防重叠松弛（v8，稠密度自动编排）：度数半径换算进布局坐标系
               （默认视距下 px/布局单位 = K/D = min(w,h)×0.5×(D/2.2)），把
               「两球面间距 < 间距系数×半径和」的节点对沿连线推开、超界者拉回
               单位球。固定迭代轮数纯算术，同声明恒同布局（确定性不破）。 */
            var pxPerUnit = 0.5 * (DEFAULT_DISTANCE / 2.2) * Math.min(width, height);
            var lrad = [];
            for (var i4a = 0; i4a < refs.length; i4a++) {
                lrad.push(baseRadius * sizeFactor(refs[i4a]) / pxPerUnit);
            }
            var SPACING = 1.3, RELAX_ROUNDS = 90, LAYOUT_BALL = 0.56;
            for (var it2 = 0; it2 < RELAX_ROUNDS; it2++) {
                for (var p1 = 0; p1 < refs.length; p1++) {
                    for (var q1 = p1 + 1; q1 < refs.length; q1++) {
                        var dx1 = pts[q1].x - pts[p1].x,
                            dy1 = pts[q1].y - pts[p1].y,
                            dz1 = pts[q1].z - pts[p1].z;
                        var dd = Math.sqrt(dx1 * dx1 + dy1 * dy1 + dz1 * dz1) || 1e-6;
                        var need = (lrad[p1] + lrad[q1]) * SPACING;
                        if (dd < need) {
                            var push = (need - dd) * 0.5 / dd;
                            pts[p1].x -= dx1 * push; pts[p1].y -= dy1 * push; pts[p1].z -= dz1 * push;
                            pts[q1].x += dx1 * push; pts[q1].y += dy1 * push; pts[q1].z += dz1 * push;
                        }
                    }
                }
                for (var k4 = 0; k4 < refs.length; k4++) {
                    var m2 = Math.sqrt(pts[k4].x * pts[k4].x + pts[k4].y * pts[k4].y
                                       + pts[k4].z * pts[k4].z) || 1e-6;
                    // 收边目标 = LAYOUT_BALL（默认取景框内），下限防负 cap 翻转位置
                    var cap = Math.max(0.05, LAYOUT_BALL - lrad[k4]);
                    if (m2 > cap) {
                        var sc = cap / m2;
                        pts[k4].x *= sc; pts[k4].y *= sc; pts[k4].z *= sc;
                    }
                }
            }
            state.pos = {};
            lradMap = {};
            for (var i3 = 0; i3 < refs.length; i3++) {
                state.pos[refs[i3]] = pts[i3] || { x: 0, y: 0, z: 0 };
                lradMap[refs[i3]] = lrad[i3] || 0.04;
            }
            return state.pos;
        }

        /* ===== 真 3D 向量工具（v12 R2/R9：不引入任何角度参数化近似）===== */
        function v3(x, y, z) { return { x: x, y: y, z: z }; }
        function vAdd(a, b) { return v3(a.x + b.x, a.y + b.y, a.z + b.z); }
        function vSub(a, b) { return v3(a.x - b.x, a.y - b.y, a.z - b.z); }
        function vScale(a, s) { return v3(a.x * s, a.y * s, a.z * s); }
        function vDot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
        function vCross(a, b) {
            return v3(a.y * b.z - a.z * b.y,
                      a.z * b.x - a.x * b.z,
                      a.x * b.y - a.y * b.x);
        }
        function vLen(a) { return Math.sqrt(vDot(a, a)); }
        function vNorm(a) {
            var m = vLen(a) || 1;
            return v3(a.x / m, a.y / m, a.z / m);
        }
        /* Rodrigues 轴角旋转：v 绕单位轴 n 转 φ（右手法则） */
        function vRotAxis(v, n, phi) {
            var c = Math.cos(phi), s = Math.sin(phi);
            var k = vCross(n, v), d = vDot(n, v);
            return vAdd(vAdd(vScale(v, c), vScale(k, s)), vScale(n, d * (1 - c)));
        }

        /* ===== 飞船（v12 R9）：刚体 = 位置 + 动量速度 + 全 3D 姿态基 =====
           完整 6-DoF：姿态 = 正交基三轴（r̂ 右/û 上/f̂ 前），所有转动都是
           绕（局部或目标）轴的刚性旋转——整组基同转，Rodrigues 轴角推进，
           每次 Gram-Schmidt 再正交化消浮点漂移。无 yaw/pitch 角度参数化、
           无万向锁、无「世界上下」特权轴——太空船没有下。
           相机 = 追尾刚体：C = S − f̂·CHASE + û·LIFT，视线沿 f̂（R2）。 */
        var CHASE = 0.12;            // 追尾臂长（固定，用户明示不缩放）
        var SHIP_R = 0.0012;         // 船体碰撞半径（小于着陆腿长，表面可降落）
        var G_SURF = 0.30;           // 星球表面重力加速度（悬停油门 ~0.3）
        var GRAV_RANGE = 12;         // 重力作用域（×R，超出 = 深空无重力）
        var THRUST = 1.0;            // 满油门加速度（单位/s²）
        var DRAG = 0.9;              // 速度阻尼系数（1/s）——动量滑行
        var TURN_RATE = 2.2;         // 自动驾驶最大转向角速度（rad/s）
        var TURN_MANUAL = 1.6;       // 手动转向角速度（满杆，rad/s）
        var THRUST_RAMP = 0.5;       // W/S 长按油门斜坡（满程 2s）
        /* 运动法则引擎（v15）：正式路径 = @refs 内嵌的 Z《飞船运动法则》
           （window.ShipPhysics，角动量惯性——ω 向目标收敛，任何转向都是
           连续弧线，绝无瞬间掉头/转向）；缺引擎（新鲜库）时回退内建同律
           实现。法则参数以引擎导出为准。 */
        var PHYS = (typeof ShipPhysics !== 'undefined') ? ShipPhysics : null;
        var W_MAX = PHYS ? PHYS.W_MAX : 2.5;
        if (!PHYS) {
            PHYS = (function () {   // 内建同律回退（与 Z 版逐条一致）
                function rotAxis(v, n, phi) {
                    var c = Math.cos(phi), s = Math.sin(phi);
                    var k = vCross(n, v), d = vDot(n, v);
                    return vAdd(vAdd(vScale(v, c), vScale(k, s)),
                                vScale(n, d * (1 - c)));
                }
                return {
                    W_MAX: 2.5, W_TAU: 0.15,
                    step: function (st, cmd, dt, planets) {
                        cmd = cmd || {};
                        dt = Math.min(0.05, Math.max(0, dt)) || 0.016;
                        var wt = cmd.wTarget || v3(0, 0, 0);
                        var wl = vLen(wt);
                        if (wl > 2.5) { wt = vScale(wt, 2.5 / wl); }
                        var ease = Math.min(1, (dt / 0.15) || 1);
                        st.w = vAdd(st.w, vScale(vSub(wt, st.w), ease));
                        var wl2 = vLen(st.w);
                        if (wl2 > 1e-9) {
                            var ax = vScale(st.w, 1 / wl2);
                            var phi = Math.min(wl2 * dt, Math.PI - 1e-6);
                            shipRotate(ax, phi);
                        }
                        if (cmd.thrustDir && cmd.accel) {
                            st.vel = vAdd(st.vel, vScale(cmd.thrustDir,
                                cmd.accel * 1.0 * dt));
                        }
                        st.vel = vScale(st.vel, Math.max(0, 1 - 0.9 * dt));
                        if ((!cmd.accel || !cmd.thrustDir)
                                && vLen(st.vel) < 5e-4) {
                            st.vel = v3(0, 0, 0);
                        }
                        var prev = v3(st.pos.x, st.pos.y, st.pos.z);
                        st.pos = vAdd(st.pos, vScale(st.vel, dt));
                        /* L4 扫掠碰撞 + L4b 贴面停驻（与 Z 版 v4 同律） */
                        if (planets) {
                            for (var i = 0; i < planets.length; i++) {
                                var p = planets[i];
                                var seg = vSub(st.pos, prev);
                                var segLen = vLen(seg);
                                var hit = false;
                                if (segLen > 1e-12) {
                                    var sd = vScale(seg, 1 / segLen);
                                    var co = vSub(p, prev);
                                    var tca = vDot(co, sd);
                                    if (tca > -p.r && tca < segLen + p.r) {
                                        var d2v = vDot(co, co) - tca * tca;
                                        if (d2v <= p.r * p.r) {
                                            var thc = Math.sqrt(
                                                p.r * p.r - d2v);
                                            var tHit = tca - thc;
                                            if (tHit <= segLen
                                                    && tHit >= -p.r) {
                                                tHit = Math.max(0,
                                                    Math.min(segLen, tHit));
                                                var hp = vAdd(prev,
                                                    vScale(sd, tHit));
                                                var n = vNorm(vSub(hp, p));
                                                st.pos = vAdd(p,
                                                    vScale(n, p.r + 1e-5));
                                                var vn = vDot(st.vel, n);
                                                if (vn < 0) {
                                                    /* 恢复系数随撞击速度
                                                       渐变：轻触粘住、重撞弹开 */
                                                    var e = 0.35 * Math.max(0,
                                                        Math.min(1,
                                                            (-vn - 0.30)
                                                            / 0.30));
                                                    var vN = vScale(n, vn);
                                                    var vT = vSub(st.vel, vN);
                                                    st.vel = vSub(
                                                        vScale(vT, 0.85),
                                                        vScale(vN, e));
                                                }
                                                hit = true;
                                            }
                                        }
                                    }
                                }
                                if (!hit) {
                                    var dd = vSub(st.pos, p);
                                    var dl = vLen(dd) || 1e-9;
                                    if (dl < p.r) {
                                        var nn = vScale(dd, 1 / dl);
                                        st.pos = vAdd(p, vScale(nn, p.r));
                                        var vn2 = vDot(st.vel, nn);
                                        if (vn2 < 0) {
                                            st.vel = vSub(st.vel, vScale(nn,
                                                vn2 * 1.35));
                                        }
                                    }
                                }
                            }
                        }
                        /* L4b 贴面停驻：法向支撑（抵消重力）+ 摩擦止滑 */
                        if (planets) {
                            for (var j = 0; j < planets.length; j++) {
                                var q = planets[j];
                                var qd = vSub(st.pos, q);
                                var qdl = vLen(qd) || 1e-9;
                                if (qdl > q.r + 6e-4) { continue; }
                                var qn = vScale(qd, 1 / qdl);
                                if (qdl < q.r) {
                                    st.pos = vAdd(q, vScale(qn, q.r));
                                }
                                var qvn = vDot(st.vel, qn);
                                if (qvn < 0) {
                                    st.vel = vSub(st.vel, vScale(qn, qvn));
                                }
                                var qvT = vSub(st.vel,
                                    vScale(qn, vDot(st.vel, qn)));
                                st.vel = vSub(st.vel,
                                    vScale(qvT, Math.min(1, 8 * dt)));
                            }
                        }
                        return st;
                    }
                };
            })();
        }
        var ship = {
            pos: null,               // S
            r: null, u: null, f: null,   // 姿态基（正交单位）
            vel: null,               // v⃗（动量）
            w: null,                 // 世界系角速度（rad/s，角动量状态）
            throttle: 0,             // 0..1（dolly 累计 / W-S 斜坡）
            stick: { yaw: 0, pitch: 0 },   // 手动转向杆（-1..1，setStick）
            thrust: 0,               // 油门斜坡方向（-1/0/1，setThrust）
            auto: null,              // {ref} 着陆/回港目标（母星=最大星球）
            landed: null,            // 停驻星球 ref（触地涌现，每帧派生）
            placed: false, lastT: 0
        };
        /* 姿态刚性旋转：整组基绕轴同转 + 再正交化（f 定向、u 投影正交、
           r = f×u 补齐），数值零漂移 */
        function shipRotate(axis, phi) {
            ship.f = vNorm(vRotAxis(ship.f, axis, phi));
            ship.u = vNorm(vRotAxis(ship.u, axis, phi));
            ship.r = vNorm(vRotAxis(ship.r, axis, phi));
            ship.u = vNorm(vSub(ship.u, vScale(ship.f,
                vDot(ship.u, ship.f))));
            ship.r = vNorm(vCross(ship.f, ship.u));
        }
        /* 出生位姿（v16，Outer Wilds 式开局）：**落在母星表面**——
           全图最大（度数半径最大）的星球，着陆腿着地、机头朝天
           （n̂ = 朝世界中心的切点方向），给油即垂直起飞。复位回港 =
           自动驾驶降落回母星表面。 */
        var homeRef = null;
        function findHomeRef() {
            if (homeRef) { return homeRef; }
            var pos = positions();
            var best = null, br = -1;
            for (var i = 0; i < refs.length; i++) {
                var rr = lradMap[refs[i]] || 0.04;
                if (rr > br) { br = rr; best = refs[i]; }
            }
            homeRef = best || (refs.length ? refs[0] : null);
            return homeRef;
        }
        /* 表面法线参考系辅助：n̂ = 表面向外的“上”；朝图心切向 = 着陆
           相机与起飞拉起的参考方向 */
        function homeNormal() {
            var pos = positions();
            var P = pos[findHomeRef()] || v3(0, 0, 0);
            return vNorm(vSub(v3(0, 0, 0), P));
        }
        function shipPoseFromOrbit(o) {
            var pos = positions();
            var ref = findHomeRef();
            var P = pos[ref] || v3(0, 0, 0);
            var Rb = (lradMap[ref] || 0.04);
            var n0 = homeNormal();
            /* 停驻 = 体积相触：球心距 = R + SHIP_R（碰撞球贴壳） */
            ship.pos = vAdd(P, vScale(n0, Rb + SHIP_R + 2e-4));
            ship.f = n0;                       // 机头 = 表面法线（朝天）
            var uRef = Math.abs(ship.f.y) > 0.98 ? v3(0, 0, 1) : v3(0, 1, 0);
            ship.r = vNorm(vCross(ship.f, uRef));
            ship.u = vNorm(vCross(ship.r, ship.f));
            ship.vel = v3(0, 0, 0);
            ship.w = v3(0, 0, 0);
            ship.throttle = 0;
            ship.thrust = 0;
            ship.stick.yaw = 0; ship.stick.pitch = 0;
            ship.auto = null;
            ship.landed = ref;
            state.focus = ref;                 // 母星 = 开局锚点（白双环）
        }
        /* 机头转向目标方向（共用原语）：轴角刚性旋转；f̂ 与目标共线（含
           反向 180°）时叉积退化，绕右轴旋转脱离奇异位。 */
        function shipTurnToward(target, maxAngle) {
            var cr = vCross(ship.f, target);
            var crl = vLen(cr);
            var phi = Math.acos(Math.max(-1,
                Math.min(1, vDot(ship.f, target))));
            if (phi < 1e-9) { return; }
            shipRotate(crl > 1e-9 ? vScale(cr, 1 / crl) : ship.r,
                       Math.min(phi, maxAngle));
        }
        /* 帧推进：转向杆（随时可打断）→ 爬出段（起飞/回港前脱离星球邻域，
           优先于一切引导）→ 自动驾驶（着陆引导 / 回港引导）→ 手动（油门
           斜坡 + 推力/阻尼）→ 位移 → 实体约束（R4） */
        function shipUpdate(now) {
            var dt = Math.min(0.05, Math.max(0, (now - (ship.lastT || now)) / 1000))
                     || 0.016;
            ship.lastT = now;
            var pos = positions();
            var st = ship.stick;
            var speed = vLen(ship.vel);
            var cmd = { wTarget: v3(0, 0, 0), thrustDir: null, accel: 0 };
            var autoP = ship.auto ? pos[ship.auto.ref] : null;
            if (ship.auto && pos[ship.auto.ref]) {
                /* 着陆引导：目标 = 体积相触面（R + SHIP_R） */
                var P = pos[ship.auto.ref];
                var Rt = (lradMap[ship.auto.ref] || 0.04) + SHIP_R;
                var toP = vSub(P, ship.pos);
                var dist = vLen(toP);
                var dirTo = vNorm(toP);
                var ax2 = vCross(ship.f, dirTo);
                var a2l = vLen(ax2);
                var phi2 = Math.acos(Math.max(-1,
                    Math.min(1, vDot(ship.f, dirTo))));
                if (a2l > 1e-9) {
                    cmd.wTarget = vScale(vNorm(ax2),
                        Math.min(phi2 * 4, TURN_RATE));
                }
                /* 表面降落剖面：末段缓降到触地速度（OW 式落腿） */
                var vWant = Math.max(0.06, Math.min(1.1, 0.7 * (dist - Rt)));
                cmd.thrustDir = ship.f;
                cmd.accel = Math.max(-1, Math.min(1, (vWant - speed) * 4));
            } else {
                /* 手动：转向杆（角速度目标）+ 油门（斜坡 + 台阶），推力沿
                   机头。给油即脱离着陆态；从星球表面给油先进爬出段。 */
                if (st.yaw) {
                    cmd.wTarget = vAdd(cmd.wTarget,
                        vScale(ship.u, -st.yaw * TURN_MANUAL));
                }
                if (st.pitch) {
                    cmd.wTarget = vAdd(cmd.wTarget,
                        vScale(ship.r, st.pitch * TURN_MANUAL));
                }
                if (ship.thrust) {
                    ship.throttle = Math.max(0, Math.min(1,
                        ship.throttle + ship.thrust * THRUST_RAMP * dt));
                }
                if (ship.throttle > 0) {
                    cmd.thrustDir = ship.f;
                    cmd.accel = ship.throttle;
                }
            }
            /* 行星重力（v16，Outer Wilds 式）：最近星球 GRAV_RANGE·R 内
               g = G_SURF·R²/d² 指向星心（悬停需 ~0.3 油门），域外 = 深空
               无重力；着陆态 resting 不计 */
            if (!ship.landed) {
                var gBest = null, gD = 1e9;
                for (var gi = 0; gi < refs.length; gi++) {
                    var gP = pos[refs[gi]];
                    var gR = (lradMap[refs[gi]] || 0.04);
                    var gd = vLen(vSub(ship.pos, gP));
                    if (gd < gR * GRAV_RANGE && gd < gD) {
                        gD = gd; gBest = { p: gP, r: gR };
                    }
                }
                if (gBest) {
                    var gMag = Math.min(1.2, G_SURF * gBest.r * gBest.r
                        / (gD * gD));
                    cmd.gravity = vScale(vNorm(vSub(gBest.p, ship.pos)), gMag);
                }
            }
            /* 运动法则引擎积分（L1 角动量 / L2 刚性旋转 / L3 动量+重力 /
               L4 碰撞）——所有转向都经 ω 惯性收敛，绝无瞬间掉头 */
            var planets = [];
            for (var i = 0; i < refs.length; i++) {
                var ref2 = refs[i];
                planets.push({ x: pos[ref2].x, y: pos[ref2].y, z: pos[ref2].z,
                               r: (lradMap[ref2] || 0.04) + SHIP_R });
            }
            PHYS.step(ship, cmd, dt, planets);
            /* 着陆 = 触地涌现（v18）：体积碰撞产生后自然停驻——贴面且
               低速即「在星球上」（HUD/停机坪相机随之）；没有落地动作、
               没有姿态快照，自动驾驶在触地一刻使命完成自动解除。起飞
               同理：推力沿机头、大过重力就自然离开。 */
            ship.landed = null;
            if (vLen(ship.vel) < 0.35) {
                for (var li = 0; li < refs.length; li++) {
                    var lP = pos[refs[li]];
                    var lR = (lradMap[refs[li]] || 0.04);
                    if (vLen(vSub(ship.pos, lP))
                            <= lR + SHIP_R + 6e-4) {
                        ship.landed = refs[li];
                        break;
                    }
                }
            }
            if (ship.landed && ship.auto) {
                ship.auto = null;
                ship.thrust = 0;
            }
        }
        /* 追尾/环绕相机（v13 R2）：机位 = 飞船后方固定臂长；state.look =
           环绕角——绕局部 û 平摇（look.y）、绕右轴俯仰（look.x）把追尾位
           方向转开，look ≠ 0 时相机绕飞船公转、始终 look-at 飞船中心
           （拖动只动镜头，与飞船姿态解耦）。SpringArm 防穿：星球挡在
           飞船→机位线段上时沿臂截短到交点前 ε（不横向推开）。 */
        function chaseBasis() {
            var pos = positions();
            /* 着陆相机（v16）：停在地表时相机贴地、沿切向看向图心——
               星球地平线在画面下方弯曲铺开（OW 出舱视角感）；起飞/
               环绕时走常规定位 */
            var restRef = ship.landed;   // 停机坪相机（触地停驻时）
            if (restRef && pos[restRef]) {
                var nUp = vNorm(vSub(ship.pos, pos[restRef]));
                var toO2 = vSub(v3(0, 0, 0), ship.pos);
                var tan2 = vSub(toO2, vScale(nUp, vDot(toO2, nUp)));
                var tdir = vLen(tan2) > 1e-6 ? vNorm(tan2)
                    : vNorm(vCross(nUp, ship.r));
                /* 机位 = 沿切向后撤 + 法向上抬，视线 look-at 飞船（微俯视：
                   星球地平线在画面上方弯曲铺开） */
                /* 侧向偏移 = 3/4 停机坪视角（正对机尾只会看到窄截面） */
                var c2 = vAdd(ship.pos, vAdd(
                    vAdd(vScale(tdir, -CHASE * 0.8),
                         vScale(nUp, CHASE * 0.28)),
                    vScale(ship.r, CHASE * 0.55)));
                var fwd2 = vNorm(vSub(ship.pos, c2));
                var upRef2 = Math.abs(vDot(fwd2, nUp)) > 0.95 ? ship.r : nUp;
                var r2b = vNorm(vCross(fwd2, upRef2));
                var u2b = vNorm(vCross(r2b, fwd2));
                var lk2 = state.look;   // 环绕检查角叠加（绕机位转头）
                if (lk2 && (lk2.x || lk2.y)) {
                    if (lk2.y) {
                        fwd2 = vRotAxis(fwd2, u2b, -lk2.y);
                        r2b = vRotAxis(r2b, u2b, -lk2.y);
                    }
                    if (lk2.x) {
                        fwd2 = vRotAxis(fwd2, r2b, lk2.x);
                        u2b = vRotAxis(u2b, r2b, lk2.x);
                    }
                }
                return { c: c2, r: r2b, u: u2b, f: fwd2 };
            }
            /* 基准追尾位 = 正后方偏上 0.22（后上 3/4 视角：机身与翼面同见） */
            var dir = vNorm(vAdd(vScale(ship.f, -1), vScale(ship.u, 0.22)));
            var lk = state.look;
            if (lk && (lk.x || lk.y)) {
                if (lk.y) { dir = vRotAxis(dir, ship.u, -lk.y); }
                if (lk.x) { dir = vRotAxis(dir, ship.r, lk.x); }
            }
            var dn = vNorm(dir);
            var arm = CHASE;
            for (var i = 0; i < refs.length; i++) {   // SpringArm 截短
                var ref = refs[i];
                var co = vSub(pos[ref], ship.pos);
                var tca = vDot(co, dn);
                if (tca <= 0) { continue; }
                var d2 = vDot(co, co) - tca * tca;
                var Rn = (lradMap[ref] || 0.04) + 0.008;
                if (d2 > Rn * Rn) { continue; }
                var tHit = tca - Math.sqrt(Rn * Rn - d2);
                if (tHit > 0.02 && tHit < arm) { arm = tHit - 0.008; }
            }
            var c = vAdd(ship.pos, vScale(dn, Math.max(0.02, arm)));
            var fwd = vNorm(vSub(ship.pos, c));   // look-at 飞船中心
            var upRef = Math.abs(vDot(fwd, ship.u)) > 0.95 ? ship.r : ship.u;
            var r = vNorm(vCross(fwd, upRef));
            var u = vNorm(vCross(r, fwd));
            return { c: c, r: r, u: u, f: fwd };
        }

        /* 透视投影（R2/R3，真实针孔相机）：视图变换 q = (d·r̂, d·û, d·f̂)，
           屏坐标 = (cx + K·q.x/q.z, cy − K·q.y/q.z)，深度 = q.z。屏半径按
           球面几何 K·tan(asin(R/distCam))（斜擦边物理上限，小角直除会造
           假巨盘）。q.z ≤ NEAR（近平面/身后）不画。 */
        function project(basis) {
            var pos = positions();
            var C = basis.c, rx = basis.r, ux = basis.u, fx = basis.f;
            /* R8：缓存相机世界位置（本帧所有节点的局部视角计算共用） */
            state.camW = C;
            var cx = width / 2, cyy = height / 2;
            var K = Math.min(width, height) * 0.5 * (DEFAULT_DISTANCE / 2.2)
                    * DEFAULT_DISTANCE;   // 焦距：默认机位下画幅与旧版一致
            /* R7 焦点面：焦点星球（无焦点 = 世界原点）到相机的距离 */
            var fRef = (state.focus && pos[state.focus])
                ? pos[state.focus] : { x: 0, y: 0, z: 0 };
            var fd = vLen(vSub(fRef, C));
            state.focusD = Math.max(0.05, fd);
            var out = {};
            for (var i4 = 0; i4 < refs.length; i4++) {
                var ref = refs[i4];
                var base = pos[ref];
                var d = vSub(base, C);
                var qx = vDot(d, rx), qy = vDot(d, ux), qz = vDot(d, fx);
                var distCam = vLen(d);
                var worldR = lradMap[ref] || 0.04;
                if (qz < NEAR && distCam >= worldR) {
                    out[ref] = null;   // 近平面/身后：不画（转头即回）
                    continue;
                }
                var depth = Math.max(DEPTH_FLOOR, qz);
                var k = K / depth;                       // 位置：绝对像素/世界单位
                var krel = DEFAULT_DISTANCE / depth;     // 尺寸：相对默认画幅
                var sinT = Math.min(0.98, worldR / distCam);
                var rPx = Math.min(3000,
                    K * sinT / Math.sqrt(1 - sinT * sinT));
                out[ref] = {
                    x: cx + qx / depth * K,
                    y: cyy - qy / depth * K,
                    z: qz,
                    f: krel,                             // 相对纵深（标签字号）
                    r: rPx,
                    dc: distCam,                         // 相机空间距离（R7 离焦）
                    a: 1                                 // 星球实体（R4）：恒不透明
                };
            }
            return out;
        }

        function orbitNow(orbit) {
            var ox = orbit && typeof orbit.x === 'number' ? orbit.x : 0;
            var oy = orbit && typeof orbit.y === 'number' ? orbit.y : 0;
            if (ox === 0 && oy === 0) return { x: -0.3, y: 0.5 };  // 默认视角
            return { x: Math.max(-1.4, Math.min(1.4, ox)), y: oy };
        }

        function visible(ref) {
            return Object.prototype.hasOwnProperty.call(state.meta, ref);
        }

        /* 每节点确定性固定朝向（v10 R8  load-bearing）：节点的自转轴在世界里
           钉死——同一次布局内朝向恒定，掠过它时看到的面随相对位置连续变化
           （正面 → 北极 → 背面）。哈希自 ref，同声明恒同朝向。 */
        var spinCache = {};
        function nodeSpin(ref) {
            var hit = spinCache[ref];
            if (hit) { return hit; }
            var h = 0;
            for (var i = 0; i < ref.length; i++) {
                h = (h * 31 + ref.charCodeAt(i)) % 1000003;
            }
            hit = { x: ((h % 628) / 200) - 1.57,
                    y: (((h / 7 | 0) % 628) / 200) - 1.57 };
            spinCache[ref] = hit;
            return hit;
        }

        /* 节点世界定向（v10 R8）：节点不是 billboard——每节点有确定性固定
           朝向（nodeSpin），每帧算相机世界位置 → 节点→相机视线方向逆旋进
           节点局部框架 = 该节点本帧应以什么角度渲染（掠过他北极就真的看到
           北极）。两档：小图（≤ NODE_DIRECT_MAX）逐节点裁剪圆内直渲
           styleDef（连续无跳变；景深走共享 scratch 缩尺寸渲染再放大）；
           大图共享方向图谱（经纬格渲染一次缓存，节点取最近格贴片）。无
           DOM 环境（无头验证）走直渲档（零 document 依赖，无景深）。 */
        var NODE_DIRECT_MAX = 24;
        var DIR_ATLAS_LAT = 7, DIR_ATLAS_LON = 12, DIR_ATLAS_CELL = 64;
        var DOF_DOWNSCALES = [1, 2, 4, 8];
        /* 世界单光源（各节点同一颗太阳）：旋进节点局部框架后经 orbit.light
           交给样式素材，样式缺省回退其自带常量。 */
        var LIGHT_WORLD = (function () {
            var v = [-0.45, 0.62, 0.64];
            var m = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
            return [v[0] / m, v[1] / m, v[2] / m];
        })();
        var dirAtlas = null;        // 大图档：方向图谱（一次性渲染缓存）
        var dirAtlasDof = null;     // [档] = 图谱降采样副本（一次性生成）
        var dofScratch = null;      // 直渲档共享 scratch（逐节点即时用完即弃）

        /* 世界向量 → 节点局部框架：逆旋节点固定朝向（Rx(spin.x)·Ry(spin.y)
           的逆 = Ry⁻¹·Rx⁻¹，与 __graphRotate 同约定）。 */
        function nodeLocalDir(ref, wx, wy, wz) {
            var sp = nodeSpin(ref);
            var sx = Math.sin(sp.x), cx = Math.cos(sp.x);
            var sy = Math.sin(sp.y), cy = Math.cos(sp.y);
            var y1 = wy * cx + wz * sx, z1 = -wy * sx + wz * cx, x1 = wx;
            return { x: x1 * cy - z1 * sy, y: y1, z: x1 * sy + z1 * cy };
        }
        /* R8 核心：节点局部视角角度 = 样式素材 render(ctx,w,h,t,{x,y}) 的
           取景约定互逆（样式按 rotY(yaw)→rotX(pitch) 转球后沿 +z 看，
           相机局部方位 d = (−cos x·sin y, sin x, cos x·cos y)）。 */
        function nodeViewAngles(ref, pos) {
            var cw = state.camW;
            var dx = cw.x - pos.x, dy = cw.y - pos.y, dz = cw.z - pos.z;
            var m = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
            var d = nodeLocalDir(ref, dx / m, dy / m, dz / m);
            return { x: Math.asin(Math.max(-1, Math.min(1, d.y))),
                     y: Math.atan2(-d.x, d.z) };
        }
        function nodeLightLocal(ref) {
            return nodeLocalDir(ref, LIGHT_WORLD[0], LIGHT_WORLD[1],
                                LIGHT_WORLD[2]);
        }
        function ensureDirAtlas() {
            if (dirAtlas || typeof document === 'undefined') { return; }
            dirAtlas = document.createElement('canvas');
            dirAtlas.width = DIR_ATLAS_LON * DIR_ATLAS_CELL;
            dirAtlas.height = DIR_ATLAS_LAT * DIR_ATLAS_CELL;
            var actx = dirAtlas.getContext('2d');
            for (var r = 0; r < DIR_ATLAS_LAT; r++) {
                var phi = -Math.PI / 2 + (r / (DIR_ATLAS_LAT - 1)) * Math.PI;
                for (var c = 0; c < DIR_ATLAS_LON; c++) {
                    var th = (c / DIR_ATLAS_LON) * Math.PI * 2 - Math.PI;
                    actx.save();
                    actx.translate(c * DIR_ATLAS_CELL, r * DIR_ATLAS_CELL);
                    try {
                        styleDef.render(actx, DIR_ATLAS_CELL, DIR_ATLAS_CELL,
                                        0, { x: phi, y: th });
                    } catch (err) { /* 样式素材渲染异常不拖垮整图 */ }
                    actx.restore();
                }
            }
            dirAtlasDof = [null];
            for (var l = 1; l < DOF_DOWNSCALES.length; l++) {
                var cvs = document.createElement('canvas');
                cvs.width = Math.max(8, Math.round(dirAtlas.width
                                                   / DOF_DOWNSCALES[l]));
                cvs.height = Math.max(8, Math.round(dirAtlas.height
                                                    / DOF_DOWNSCALES[l]));
                var c2 = cvs.getContext('2d');
                c2.drawImage(dirAtlas, 0, 0, cvs.width, cvs.height);
                dirAtlasDof.push(cvs);
            }
        }
        function dirAtlasCell(ang) {
            var row = Math.round((ang.x + Math.PI / 2) / Math.PI
                                 * (DIR_ATLAS_LAT - 1));
            row = Math.max(0, Math.min(DIR_ATLAS_LAT - 1, row));
            var col = Math.round((ang.y + Math.PI) / (2 * Math.PI)
                                 * DIR_ATLAS_LON) % DIR_ATLAS_LON;
            if (col < 0) { col += DIR_ATLAS_LON; }
            return { row: row, col: col };
        }
        /* R7 离焦 → 阶梯档位（摄影式）：景深窗随焦点距离收窄——
           blurPx = min(6, |distCam − focus| / max(0.35, focus·0.22) · 4)，
           <1 锐利 / <3 ÷2 / <5 ÷4 / 其余 ÷8。焦点近（深潜）时邻球
           迅速离焦，焦点远（全局视角）时全景清晰。 */
        function dofLevel(pr) {
            var dc = pr.dc == null ? 3.4 : pr.dc;
            var focus = state.focusD == null ? 3.4 : state.focusD;
            var scale = Math.max(0.35, focus * 0.22);
            var blurPx = Math.min(6, Math.abs(dc - focus) / scale * 4);
            return blurPx < 1 ? 0 : blurPx < 3 ? 1 : blurPx < 5 ? 2 : 3;
        }

        function drawNode(ctx, pr, ref, hovered, directTier) {
            if (!pr.a || pr.a < 0.02) { return; }   // 近距溶解：贴面透明不画
            var x = pr.x, y = pr.y, radius = pr.r;
            var name = (state.meta[ref] && state.meta[ref].name) || '';
            ctx.save();
            ctx.globalAlpha = pr.a;
            if (styleDef && typeof styleDef.render === 'function') {
                /* R8 世界定向：该节点本帧在自身局部框架里的视角 + 世界同一
                   光源；直渲档裁剪圆内逐节点渲染（连续），图谱档取最近方向
                   格贴片 + R7 景深档位副本 + 深度明暗（远暗近亮） */
                var ang = nodeViewAngles(ref, positions()[ref]);
                var lite = nodeLightLocal(ref);
                var lvl = dofLevel(pr);
                if (directTier) {
                    if (lvl > 0 && typeof document !== 'undefined') {
                        /* R7 直渲档景深：缩尺寸渲染进共享 scratch，双线性
                           放大 = 柔和离焦（scratch 逐节点即时用完，不保留） */
                        var ds = DOF_DOWNSCALES[lvl];
                        var ss = Math.max(8, Math.round(radius * 2 / ds));
                        if (!dofScratch) {
                            dofScratch = document.createElement('canvas');
                        }
                        if (dofScratch.width !== ss) {
                            dofScratch.width = dofScratch.height = ss;
                        }
                        var sctx = dofScratch.getContext('2d');
                        sctx.setTransform(1, 0, 0, 1, 0, 0);
                        sctx.clearRect(0, 0, ss, ss);
                        try {
                            styleDef.render(sctx, ss, ss, 0,
                                            { x: ang.x, y: ang.y, light: lite });
                        } catch (err) { /* 样式素材渲染异常不拖垮整图 */ }
                        ctx.drawImage(dofScratch, x - radius, y - radius,
                                      radius * 2, radius * 2);
                    } else {
                        ctx.save();
                        ctx.beginPath();
                        ctx.arc(x, y, radius, 0, Math.PI * 2);
                        ctx.clip();
                        ctx.translate(x - radius, y - radius);
                        try {
                            styleDef.render(ctx, radius * 2, radius * 2, 0,
                                            { x: ang.x, y: ang.y, light: lite });
                        } catch (err) { /* 样式素材渲染异常不拖垮整图 */ }
                        ctx.restore();
                    }
                } else {
                    var cell = dirAtlasCell(ang);
                    var src = (lvl > 0 && dirAtlasDof && dirAtlasDof[lvl])
                        ? dirAtlasDof[lvl] : dirAtlas;
                    var cs = DIR_ATLAS_CELL / (DOF_DOWNSCALES[lvl] || 1);
                    ctx.drawImage(src, cell.col * cs, cell.row * cs, cs, cs,
                                  x - radius, y - radius,
                                  radius * 2, radius * 2);
                }
                var dim = Math.max(0, Math.min(0.5, (1.55 - pr.f) * 0.38));
                if (dim > 0.01) {
                    ctx.beginPath();
                    ctx.arc(x, y, radius, 0, Math.PI * 2);
                    ctx.fillStyle = 'rgba(2,6,23,' + dim.toFixed(3) + ')';
                    ctx.fill();
                }
            } else {
                ctx.beginPath();
                ctx.arc(x, y, radius - 2, 0, Math.PI * 2);
                ctx.fillStyle = 'hsl(' + __graphNodeHue(ref) + ', 55%, 55%)';
                ctx.fill();
                if (name && state.decor) {
                    ctx.fillStyle = '#fff';
                    ctx.font = 'bold ' + Math.round(radius) + 'px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(name.slice(0, 1), x, y + 1);
                }
            }
            ctx.beginPath();
            ctx.arc(x, y, radius, 0, Math.PI * 2);
            ctx.strokeStyle = hovered ? '#f6ad55' : 'rgba(100,116,139,0.5)';
            ctx.lineWidth = hovered ? 3 : 1;
            ctx.stroke();
            if (state.focus === ref) {   // 锚点标识：白色双环
                ctx.beginPath();
                ctx.arc(x, y, radius + 4, 0, Math.PI * 2);
                ctx.strokeStyle = 'rgba(255,255,255,0.95)';
                ctx.lineWidth = 2;
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(x, y, radius + 8, 0, Math.PI * 2);
                ctx.strokeStyle = 'rgba(255,255,255,0.45)';
                ctx.lineWidth = 1;
                ctx.stroke();
            }
            if (name && state.decor) {
                /* 深度明暗：zrel = 焦距面 − 节点深度（正 = 比焦点近更亮），
                   与旧 z 语义同分布（布局球 ±0.56 → 明暗带 0.55..1） */
                var zrel = state.focusD - pr.z;
                var depth = Math.max(0.25, Math.min(1, (zrel + 1) / 2 + 0.35));
                // 标签跟随透视（v7）：字号随距离/推拉如实缩放，内容恒定——
                // 远看什么字，放大就是同一个字变大，不省略不折行
                var fontK = pr.f * 0.9;
                ctx.font = Math.max(6, Math.round(12 * fontK)) + 'px sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'top';
                // 深浅底通吃：深色描边光晕 + 白字（宿主背景浅时靠光晕托字）
                ctx.lineJoin = 'round';
                ctx.lineWidth = 3;
                ctx.strokeStyle = 'rgba(15,23,42,' + (0.8 * depth).toFixed(3) + ')';
                ctx.strokeText(name, x, y + radius + 5);
                ctx.fillStyle = hovered
                    ? 'rgba(251,211,141,' + depth + ')'
                    : 'rgba(255,255,255,' + (0.92 * depth).toFixed(3) + ')';
                ctx.fillText(name, x, y + radius + 5);
            }
            ctx.restore();
        }

        /* ===== 飞船 3D 网格（v13 R9）：真 3D 管线，不是贴图 =====
           模型空间：+z 机头、+y 上、+x 右（与姿态基 r̂/û/f̂ 同构）。机身 =
           截面环放样（鼻锥 → 座舱环 → 中段环 → 尾环 → 尾盖），翼/鳍 = 双面
           平板（不剔除背面，画家序自遮挡；着色取 |n·L|）。全部面法线在
           构建期自动外向定向（叉积与「面心−模型心」同号校验）。 */
        var shipMesh = null;
        function buildShipMesh() {
            if (shipMesh) { return shipMesh; }
            var verts = [], faces = [];
            function addV(p) { verts.push(p); return verts.length - 1; }
            function addFace(a, b, c, col, two) {
                faces.push({ a: a, b: b, c: c, col: col, two: two === true });
            }
            function ring(z, rT, rS, rB) {
                return [addV(v3(0, rT, z)), addV(v3(rS, 0, z)),
                        addV(v3(0, -rB, z)), addV(v3(-rS, 0, z))];
            }
            var HULL = [206, 216, 234], DARK = [128, 144, 176],
                COCK = [56, 96, 190];
            var nose = addV(v3(0, 0.02, 1.15));
            var r1 = ring(0.32, 0.13, 0.15, 0.11);
            var r2 = ring(-0.08, 0.16, 0.38, 0.18);
            var r3 = ring(-0.85, 0.12, 0.30, 0.12);
            var tail = addV(v3(0, 0, -0.92));
            function quad(ra, rb, col) {
                for (var i = 0; i < 4; i++) {
                    var j = (i + 1) % 4;
                    addFace(ra[i], rb[i], rb[j], col);
                    addFace(ra[i], rb[j], ra[j], col);
                }
            }
            var i, j;
            for (i = 0; i < 4; i++) {   // 鼻锥（顶/左两瓣染座舱色）
                j = (i + 1) % 4;
                addFace(nose, r1[i], r1[j], (i === 0 || i === 3)
                    ? COCK : HULL);
            }
            quad(r1, r2, HULL);
            quad(r2, r3, HULL);
            for (i = 0; i < 4; i++) {   // 尾盖
                j = (i + 1) % 4;
                addFace(tail, r3[j], r3[i], DARK);
            }
            addFace(r2[3], addV(v3(-1.05, -0.16, -0.58)), r3[3], DARK, true);
            addFace(r2[1], r3[1], addV(v3(1.05, -0.16, -0.58)), DARK, true);
            addFace(addV(v3(0, 0.13, -0.15)), addV(v3(0, 0.55, -0.72)),
                    addV(v3(0, 0.06, -0.85)), HULL, true);
            for (i = 0; i < faces.length; i++) {   // 法线自动外向定向
                var f = faces[i];
                var a = verts[f.a], b = verts[f.b], c = verts[f.c];
                var cx = (a.x + b.x + c.x) / 3, cy = (a.y + b.y + c.y) / 3,
                    cz = (a.z + b.z + c.z) / 3;
                var nx = (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y);
                var ny = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z);
                var nz = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
                if (!f.two && nx * cx + ny * cy + nz * cz < 0) {
                    var tmp = f.b; f.b = f.c; f.c = tmp;
                    nx = -nx; ny = -ny; nz = -nz;
                }
                var m = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
                f.n = v3(nx / m, ny / m, nz / m);
                f.ctr = v3(cx, cy, cz);
                f.j = ((i * 31 + 17) % 9) / 9;   // 逐面微色差
            }
            shipMesh = { verts: verts, faces: faces, scale: 0.0050,
                         tail: v3(0, 0, -0.95) };
            return shipMesh;
        }
        /* 飞船渲染：模型 → 世界（姿态基映射）→ 相机 → 屏幕，背面剔除 +
           画家序 + 世界光平光着色（双面翼取 |n·L|）+ 跨星球遮挡（屏幕圆盘
           + 深度）。尾焰 = 速度驱动的暖光晕（尾喷口投影位置）。 */
        function drawShipMesh(ctx, basis, pr) {
            var mesh = buildShipMesh();
            var K = Math.min(width, height) * 0.5 * (DEFAULT_DISTANCE / 2.2)
                    * DEFAULT_DISTANCE;
            var rel = vSub(ship.pos, basis.c);
            var ox = vDot(rel, basis.r), oy = vDot(rel, basis.u),
                oz = vDot(rel, basis.f);
            /* 姿态基 → 相机基 的 3×3 旋转（列 = ship 轴在相机轴上的投影） */
            var rr = vDot(ship.r, basis.r), ru = vDot(ship.r, basis.u),
                rf = vDot(ship.r, basis.f);
            var ur = vDot(ship.u, basis.r), uu = vDot(ship.u, basis.u),
                uf = vDot(ship.u, basis.f);
            var fr = vDot(ship.f, basis.r), fu = vDot(ship.f, basis.u),
                ff = vDot(ship.f, basis.f);
            var s = mesh.scale, q = [], i;
            for (i = 0; i < mesh.verts.length; i++) {
                var p = mesh.verts[i];
                q.push({ x: ox + s * (p.x * rr + p.y * ur + p.z * fr),
                         y: oy + s * (p.x * ru + p.y * uu + p.z * fu),
                         z: oz + s * (p.x * rf + p.y * uf + p.z * ff) });
            }
            function proj(v) {
                return { x: width / 2 + v.x / v.z * K,
                         y: height / 2 - v.y / v.z * K };
            }
            /* 尾喷口（模型 (0,0,-0.95)）经同一 3×3 映射投到相机空间 */
            var tp = { x: ox - s * 0.95 * fr,
                       y: oy - s * 0.95 * fu,
                       z: oz - s * 0.95 * ff };
            var order = [];
            for (i = 0; i < mesh.faces.length; i++) {
                var f = mesh.faces[i];
                var qa = q[f.a], qb = q[f.b], qc = q[f.c];
                if (qa.z < NEAR || qb.z < NEAR || qc.z < NEAR) { continue; }
                /* 相机空间法线（姿态旋转 + 相机基点积），背面剔除 */
                var nx = f.n.x * rr + f.n.y * ur + f.n.z * fr;
                var ny = f.n.x * ru + f.n.y * uu + f.n.z * fu;
                var nz = f.n.x * rf + f.n.y * uf + f.n.z * ff;
                var ctr = { x: (qa.x + qb.x + qc.x) / 3,
                            y: (qa.y + qb.y + qc.y) / 3,
                            z: (qa.z + qb.z + qc.z) / 3 };
                var ndc = nx * ctr.x + ny * ctr.y + nz * ctr.z;
                if (!f.two && ndc >= 0) { continue; }   // 背面
                var nlen = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
                var nw = f.two
                    ? v3(Math.abs(f.n.x), Math.abs(f.n.y), Math.abs(f.n.z))
                    : v3(nx / nlen, ny / nlen, nz / nlen);
                order.push({ f: f, qa: qa, qb: qb, qc: qc, ctr: ctr,
                             nw: nw, z: ctr.z });
            }
            order.sort(function (a, b) { return b.z - a.z; });   // 远→近
            var sp = vLen(ship.vel);
            ctx.save();
            ctx.lineJoin = 'round';
            for (i = 0; i < order.length; i++) {
                var it = order[i];
                var pa = proj(it.qa), pb = proj(it.qb), pc = proj(it.qc);
                /* 跨星球遮挡：面屏坐标落入某星球屏圆盘且星球近表面更近 */
                var blocked = false;
                for (var k2 = 0; k2 < refs.length; k2++) {
                    var ref5 = refs[k2];
                    var pp = pr[ref5];
                    if (!pp) { continue; }
                    var surf = pp.dc - (lradMap[ref5] || 0.04);
                    if (surf >= it.z) { continue; }
                    var fx = (pa.x + pb.x + pc.x) / 3,
                        fy = (pa.y + pb.y + pc.y) / 3;
                    var ddx = fx - pp.x, ddy = fy - pp.y;
                    if (ddx * ddx + ddy * ddy < pp.r * pp.r) {
                        blocked = true; break;
                    }
                }
                if (blocked) { continue; }
                var d = Math.max(0, it.nw.x * LIGHT_WORLD[0]
                    + it.nw.y * LIGHT_WORLD[1] + it.nw.z * LIGHT_WORLD[2]);
                /* 环境光抬高（0.45）：背光面（后视尾盖）也保持可读——
                   载具是玩家自己的东西，永远不能黑成一团 */
                var kk = (0.45 + 0.55 * d) * (0.92 + 0.16 * it.f.j);
                var col = it.f.col;
                ctx.fillStyle = 'rgb(' + Math.round(col[0] * kk) + ','
                    + Math.round(col[1] * kk) + ','
                    + Math.round(col[2] * kk) + ')';
                ctx.beginPath();
                ctx.moveTo(pa.x, pa.y);
                ctx.lineTo(pb.x, pb.y);
                ctx.lineTo(pc.x, pc.y);
                ctx.closePath();
                ctx.fill();
                ctx.strokeStyle = 'rgba(15,23,42,0.35)';
                ctx.lineWidth = 1;
                ctx.stroke();
            }
            /* 尾焰：速度驱动 + 怠速常亮微光（背光时船尾可读） */
            if (tp.z > NEAR) {
                var flame = Math.min(1, sp / 0.8);
                var idle = 0.12;
                var tproj = { x: width / 2 + tp.x / tp.z * K,
                              y: height / 2 - tp.y / tp.z * K };
                var rad = K * s * 0.5 * (0.9 + flame);
                var g = ctx.createRadialGradient(tproj.x, tproj.y,
                                                 rad * 0.15,
                                                 tproj.x, tproj.y, rad);
                var a0 = idle + (0.5 + 0.4 * flame) * Math.max(flame, 0.25);
                g.addColorStop(0, 'rgba(251,146,60,' + a0.toFixed(3) + ')');
                g.addColorStop(0.5, 'rgba(251,146,60,'
                    + (0.22 * Math.max(flame, 0.15)).toFixed(3) + ')');
                g.addColorStop(1, 'rgba(251,146,60,0)');
                ctx.fillStyle = g;
                ctx.beginPath();
                ctx.arc(tproj.x, tproj.y, rad, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.restore();
        }

        var def = {
            id: 'kg_' + Math.random().toString(36).slice(2, 10),
            name: decl.name || '图谱',
            width: width,
            height: height,
            timeline: false,
            orbit: true,
            graph: {
                refs: refs.slice(),
                edges: edges.slice(),
                setMeta: function (map) {
                    state.meta = {};
                    var m = map || {};
                    for (var k in m) {
                        if (Object.prototype.hasOwnProperty.call(m, k)) {
                            state.meta[k] = m[k];
                        }
                    }
                },
                setHover: function (ref) { state.hover = ref || null; },
                /* 点星球 = 自动驾驶着陆（R9）：轴角转向对准 → 推进剖面 →
                   入位悬停（机头指向星心，白双环 = 着陆信标）。
                   null = 取消自动驾驶，原地悬停。 */
                setFocus: function (ref) {
                    if (ref && seen[ref]) {
                        state.focus = ref;
                        ship.landed = null;
                        ship.auto = { ref: ref };
                    } else {
                        state.focus = null;
                        ship.auto = null;
                    }
                },
                getFocus: function () { return state.focus; },
                /* 油门（R9）：factor<1 加速 / >1 减速。推力沿机头，动量+阻尼
                   滑行（松油门不瞬停）；自动驾驶中手动给油 = 接管。 */
                /* 油门台阶（滚轮/捏合，一格 0.15）：自动驾驶期间忽略——
                   速度归引导剖面管，滚动/捏合不应意外打断着陆（点空白
                   才是取消）。 */
                dolly: function (factor) {
                    if (ship.auto) { return; }
                    var f = Number(factor) || 1;
                    ship.throttle = Math.max(0, Math.min(1,
                        ship.throttle + (1 - f) * 0.75));
                },
                /* 复位 = 自动驾驶回港（出生悬停位 + 出生朝向），落定后全停。
                   从星球附近出发先爬出该星球邻域再回港（防穿星直飞）。
                   点空白（setFocus(null)）才是取消。 */
                resetDistance: function () {
                    if (!ship.placed) { return; }
                    ship.throttle = 0;
                    ship.thrust = 0;
                    ship.stick.yaw = 0; ship.stick.pitch = 0;
                    /* 回港 = 自动驾驶回母星——飞过去、自然触地停驻 */
                    ship.auto = { ref: findHomeRef() };
                },
                /* 匹配速度（Outer Wilds 语义）：对焦点星球达成相对静止。
                   本站星球恒静止 → 速度归零（一次性，非持续力）。
                   手动进近/着陆前的关键辅助——动量世界里不匹配速度就
                   永远飘。 */
                matchVelocity: function () {
                    ship.vel = v3(0, 0, 0);
                },
                /* 手动转向杆（鼠标拖动 / 键盘 A/D、↑↓ / 触屏单指，按住
                   持续给角速度目标）：yaw 绕局部 û（+1 = 右转）、pitch 绕
                   局部右轴（+1 = 抬头）。非零 = 接管（取消自动驾驶）。 */
                setStick: function (st) {
                    var y = st && typeof st.yaw === 'number'
                        ? Math.max(-1, Math.min(1, st.yaw)) : 0;
                    var p = st && typeof st.pitch === 'number'
                        ? Math.max(-1, Math.min(1, st.pitch)) : 0;
                    if ((y || p) && ship.auto) { ship.auto = null; }
                    ship.stick.yaw = y;
                    ship.stick.pitch = p;
                },
                /* 油门斜坡方向（W=+1 / S=-1 长按；0 = 松开）。 */
                setThrust: function (v) {
                    var t = Math.max(-1, Math.min(1, Number(v) || 0));
                    if (t && ship.auto) { ship.auto = null; }   // 接管
                    ship.thrust = t;
                },
                /* 飞船在动？（自动驾驶/回港中、动量未收尽、转向杆/油门斜坡
                   持续）宿主据此驱动重绘。首帧 render 前飞船尚未定位
                   （fitView→camDrive 会先于此调用）——未放置恒为静止。 */
                cameraMoving: function () {
                    return !!ship.placed
                        && (!!ship.auto || vLen(ship.vel) > 2e-4
                            || !!ship.stick.yaw || !!ship.stick.pitch
                            || !!ship.thrust);
                },
                /* 调试/宿主读取：飞船刚体状态（位置/姿态/速度/油门/着陆态）。 */
                getShip: function () {
                    return {
                        pos: { x: ship.pos.x, y: ship.pos.y, z: ship.pos.z },
                        fwd: { x: ship.f.x, y: ship.f.y, z: ship.f.z },
                        up: { x: ship.u.x, y: ship.u.y, z: ship.u.z },
                        right: { x: ship.r.x, y: ship.r.y, z: ship.r.z },
                        speed: vLen(ship.vel),
                        angVel: vLen(ship.w || v3(0, 0, 0)),
                        throttle: ship.throttle,
                        stick: { yaw: ship.stick.yaw, pitch: ship.stick.pitch },
                        thrust: ship.thrust,
                        landed: ship.landed,
                        auto: ship.auto ? (ship.auto.home ? '__home__'
                            : ship.auto.ref) : null,
                        chase: CHASE
                    };
                },
                /* 调试/宿主读取：星球世界几何 {ref: {x,y,z,r}}（布局单位）。 */
                getNodes: function () {
                    var pos = positions();
                    var out = {};
                    for (var i = 0; i < refs.length; i++) {
                        var ref = refs[i];
                        out[ref] = {
                            x: pos[ref].x, y: pos[ref].y, z: pos[ref].z,
                            r: lradMap[ref] || 0.04
                        };
                    }
                    return out;
                },
                /* 装饰演示开关（宿主「隐藏」钮）：false = 连线 + 节点名称
                   不画（节点本体始终画）。 */
                setDecorations: function (visible) { state.decor = !!visible; },
                /* 自由视：绕相机局部轴转头（宿主按住空格拖动时累积，松手由
                   宿主把 look 缓动归 0）。飞船与相机位置不动。pitch 钳 ±1.4。 */
                setLook: function (look) {
                    var lx = look && typeof look.x === 'number' ? look.x : 0;
                    var ly = look && typeof look.y === 'number' ? look.y : 0;
                    state.look = { x: Math.max(-1.4, Math.min(1.4, lx)), y: ly };
                },
                getLook: function () { return { x: state.look.x, y: state.look.y }; },
                /* 拾取（R3）：过像素反投影射线与节点球求交，取最近正根——
                   真 3D 拾取，无屏幕圆距离近似。 */
                pick: function (lx, ly) {
                    var basis = state.basis;
                    if (!basis) { return null; }
                    var K = Math.min(width, height) * 0.5
                            * (DEFAULT_DISTANCE / 2.2) * DEFAULT_DISTANCE;
                    var dir = vNorm(vAdd(basis.f, vAdd(
                        vScale(basis.r, (lx - width / 2) / K),
                        vScale(basis.u, (height / 2 - ly) / K))));
                    var pos = positions();
                    var best = null, bestT = 1e18;
                    for (var i = 0; i < refs.length; i++) {
                        var ref = refs[i];
                        if (!visible(ref)) { continue; }
                        var oc = vSub(pos[ref], basis.c);
                        var tca = vDot(oc, dir);
                        if (tca < 0) { continue; }            // 球心在射线身后
                        var d2 = vDot(oc, oc) - tca * tca;
                        var R = lradMap[ref] || 0.04;
                        if (d2 > R * R) { continue; }          // 射线未击中球
                        var t = tca - Math.sqrt(R * R - d2);   // 最近交点
                        if (t > 0 && t < bestT) { bestT = t; best = ref; }
                    }
                    if (best) { return best; }
                    /* 像素容差兜底（v14）：小星球难点中——射线无命中时，
                       屏距 ≤ 星球屏半径 + 8px 的最近者当选（旧版手感） */
                    var prs = state.pr;
                    if (!prs) { return null; }
                    var best2 = null, bestD = 1e18;
                    for (var j = 0; j < refs.length; j++) {
                        var ref2 = refs[j];
                        if (!visible(ref2) || !prs[ref2]) { continue; }
                        var p2 = prs[ref2];
                        var dx = p2.x - lx, dy = p2.y - ly;
                        var lim = p2.r + 8;
                        var sd = dx * dx + dy * dy;
                        if (sd <= lim * lim && sd < bestD) {
                            bestD = sd; best2 = ref2;
                        }
                    }
                    return best2;
                }
            },
            render: function (ctx, w, h, t, orbit) {
                positions();   // 布局先行（飞船初始化与半径表依赖）
                var now = performance.now();
                /* v13：拖动 = 环绕镜头（宿主经 setLook 累积，与飞船姿态
                   解耦）；render 的 orbit 参数不再承载输入。首帧定位飞船。 */
                if (!ship.placed) {
                    shipPoseFromOrbit(orbitNow(orbit));
                    ship.placed = true;
                    ship.lastT = now;
                }
                shipUpdate(now);
                var basis = chaseBasis();
                state.basis = basis;
                // 背景层（声明 background_ref 才有）：无穷远环境——星点方向
                // 世界固定（不随飞行平移），视角 = 相机前向半球（按 f̂ 解
                // 天幕取景角）。未声明背景时保持背景恒透，宿主容器自行衬托。
                if (bgDef && typeof bgDef.render === 'function') {
                    ctx.save();
                    try {
                        bgDef.render(ctx, width, height, t, {
                            x: Math.atan2(-basis.f.y, basis.f.z),
                            y: Math.asin(Math.max(-1,
                                Math.min(1, basis.f.x)))
                        });
                    } catch (err) { /* 背景素材渲染异常不拖垮整图 */ }
                    ctx.restore();
                }
                var pr = project(basis);
                state.pr = pr;   // 拾取像素容差兜底用（pick 无 basis 副作用）
                var e;
                // 连线是什么就是什么：端点恒有投影（近平面端点除外）；
                // 「隐藏」开关关掉时整层不画。
                if (state.decor) {
                for (e = 0; e < edges.length; e++) {
                    var ed = edges[e];
                    if (!ed || !visible(ed.from) || !visible(ed.to)) { continue; }
                    var pa = pr[ed.from], pb = pr[ed.to];
                    if (!pa || !pb) { continue; }   // 端点在近平面/身后
                    var hot = state.hover === ed.from || state.hover === ed.to;
                    var dep = Math.max(0.3, Math.min(1,
                        ((state.focusD - (pa.z + pb.z) / 2) + 1) / 2 + 0.3));
                    ctx.save();
                    ctx.beginPath();
                    ctx.moveTo(pa.x, pa.y);
                    ctx.lineTo(pb.x, pb.y);
                    if (hot) {
                        ctx.strokeStyle = 'rgba(246,173,85,' + dep + ')';
                        ctx.lineWidth = 2;
                    } else {
                        ctx.strokeStyle = 'rgba(100,116,139,' + (0.55 * dep).toFixed(3) + ')';
                        ctx.lineWidth = 1;
                    }
                    ctx.stroke();
                    if (ed.label) {
                        var mx = (pa.x + pb.x) / 2, my = (pa.y + pb.y) / 2;
                        var elabel = String(ed.label).slice(0, 24);
                        ctx.font = '11px sans-serif';
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'bottom';
                        // 深浅底通吃：深色光晕 + 亮色字
                        ctx.lineJoin = 'round';
                        ctx.lineWidth = 3;
                        ctx.strokeStyle = 'rgba(15,23,42,' + (0.7 * dep).toFixed(3) + ')';
                        ctx.strokeText(elabel, mx, my - 2);
                        ctx.fillStyle = hot
                            ? 'rgba(251,211,141,' + dep + ')'
                            : 'rgba(226,232,240,' + (0.85 * dep).toFixed(3) + ')';
                        ctx.fillText(elabel, mx, my - 2);
                    }
                    ctx.restore();
                }
                }
                // 节点：画家排序按相机空间深度（远→近 = q.z 降序），
                // 星球实体恒不透明（R4）；近平面/身后的不画
                var order = [];
                for (var i5 = 0; i5 < refs.length; i5++) {
                    var ref5 = refs[i5];
                    if (!visible(ref5) || !pr[ref5]) { continue; }
                    order.push({ ref: ref5, z: pr[ref5].z });
                }
                order.sort(function (a, b) { return b.z - a.z; });
                // R8 档位：小图/无 DOM 逐节点直渲（连续转向）；大图方向图谱
                var styleOn = styleDef && typeof styleDef.render === 'function';
                var directTier = !styleOn || refs.length <= NODE_DIRECT_MAX
                    || typeof document === 'undefined';
                if (styleOn && !directTier) { ensureDirAtlas(); }
                for (var i6 = 0; i6 < order.length; i6++) {
                    var item = order[i6];
                    drawNode(ctx, pr[item.ref], item.ref,
                             state.hover === item.ref, directTier);
                }
                /* R9 飞船渲染：正式路径 = V《图谱飞船》renderWorld（网格
                   与双渲染入口都在素材里，经 @refs 内嵌引用）；素材不在位
                   （新鲜库）回退内建网格。 */
                var shipDef = (typeof MaterialRender !== 'undefined'
                    && MaterialRender.get)
                    ? MaterialRender.get('kg_ship_fighter') : null;
                if (shipDef && typeof shipDef.renderWorld === 'function') {
                    var toC = vSub(basis.c, ship.pos);
                    var toCm = vLen(toC) || 1;
                    /* 相机方位 → 飞船局部系（节点样式同约定取景角） */
                    var lr = vDot(toC, ship.r) / toCm;
                    var lu = vDot(toC, ship.u) / toCm;
                    var lf = vDot(toC, ship.f) / toCm;
                    /* 遮挡圆盘：depth = 相机→飞船视线与该星球球面的近交
                       点深度（射线-球求交，同 pick 数学）——null = 视线不
                       经过该球（不遮挡）。贴面停落时视线背离星球，船体
                       不再被所在星球整盘吞掉 */
                    var occ = [];
                    var rayD = vNorm(vSub(ship.pos, basis.c));
                    for (var i7 = 0; i7 < refs.length; i7++) {
                        var ref7 = refs[i7];
                        if (!visible(ref7) || !pr[ref7]) { continue; }
                        var ocP = positions()[ref7];
                        var ocR = lradMap[ref7] || 0.04;
                        var ocCo = vSub(ocP, basis.c);
                        var ocTca = vDot(ocCo, rayD);
                        var ocT = null;
                        if (ocTca > 0) {
                            var ocD2 = vDot(ocCo, ocCo) - ocTca * ocTca;
                            if (ocD2 <= ocR * ocR) {
                                ocT = ocTca - Math.sqrt(ocR * ocR - ocD2);
                            }
                        }
                        occ.push({ x: pr[ref7].x, y: pr[ref7].y,
                                   r: pr[ref7].r, depth: ocT });
                    }
                    var KK = Math.min(width, height) * 0.5
                        * (DEFAULT_DISTANCE / 2.2) * DEFAULT_DISTANCE;
                    var relC = vSub(ship.pos, basis.c);
                    var qz = vDot(relC, basis.f);
                    shipDef.renderWorld(ctx, {
                        cx: width / 2 + vDot(relC, basis.r) / qz * KK,
                        cy: height / 2 - vDot(relC, basis.u) / qz * KK,
                        px: KK * 0.005 / qz,
                        yaw: Math.atan2(-lr, lf),
                        pitch: Math.asin(Math.max(-1,
                            Math.min(1, lu))),
                        light: { x: vDot(v3(LIGHT_WORLD[0], LIGHT_WORLD[1],
                                      LIGHT_WORLD[2]), ship.r),
                                 y: vDot(v3(LIGHT_WORLD[0], LIGHT_WORLD[1],
                                      LIGHT_WORLD[2]), ship.u),
                                 z: vDot(v3(LIGHT_WORLD[0], LIGHT_WORLD[1],
                                      LIGHT_WORLD[2]), ship.f) },
                        speed: Math.min(1, vLen(ship.vel) / 0.8),
                        occluders: occ,
                        depth: toCm
                    });
                } else {
                    drawShipMesh(ctx, basis, pr);   // 回退：内建网格
                }
                /* 着陆 HUD（v14）：星球占满视野时名称标签在画外——着陆态
                   顶部居中常显当前星球（飞行状态属 HUD 层，不受 decor 约束） */
                if (ship.landed && state.meta[ship.landed]) {
                    var hn = state.meta[ship.landed].name || ship.landed;
                    ctx.font = 'bold 15px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'top';
                    ctx.lineJoin = 'round';
                    ctx.lineWidth = 4;
                    ctx.strokeStyle = 'rgba(15,23,42,0.85)';
                    ctx.strokeText('已着陆 · ' + hn, width / 2, 12);
                    ctx.fillStyle = 'rgba(251,211,141,0.95)';
                    ctx.fillText('已着陆 · ' + hn, width / 2, 12);
                }
            }
        };
        return def;
    }

    window.GraphRuntime = {
        computeLayout: __graphComputeLayout,
        buildGraphDef: buildGraphDef
    };
})();


/* ==== 内嵌引用结束 WORKS-2171@31 ==== */

/* ==== 内嵌引用开始 WORKS-2276@4 ==== */

/**
 * 飞船运动法则引擎（ship-physics）：图谱飞船（graph-engine v15）的物理层。
 *
 * 纯运动法则，零渲染零 DOM（物理引擎铁律：只做积分与约束，不画不监听）。
 * 被 graph-engine 运行时（Z2171）经 @refs 内嵌引用——运行时把每帧的操控
 * 意图（角速度目标 / 推力方向与幅值）交给本引擎 step()，本引擎负责让一切
 * 运动都遵守惯性法则：
 *
 * L1 角动量（防瞬间转向/掉头的核心）：姿态角速度向量 ω 向目标 ω*
 *     惯性收敛（时间常数 W_TAU），上限 W_MAX——任何转向都是连续的加速-
 *     减速弧线；反向杆量需要时间摆过中点，不存在「瞬间掉头」。
 * L2 姿态 = 正交基三轴（r̂ 右/û 上/f̂ 前）被 ω 做整组刚性旋转
 *     （Rodrigues 轴角）+ 再正交化——无 yaw/pitch 参数化、无万向锁。
 * L3 动量：速度向量 v⃗ 在推力（cmd.thrustDir × cmd.accel）与阻尼下演化，
 *     位移 = v⃗·dt；低速静噪归零（防残余速度撑着重绘）。
 * L4 实体约束（v3）：**扫掠球体碰撞**——星球 = 质量无限大的静态实体
 * （碰撞绝不改变其坐标），飞船 = 动态实体；prev→new 线段与球的最早
 * 交点处停靠，速度按恢复系数反弹（法向 ×BOUNCE 反向、切向 ×(1−FRIC)）
 * ——碰撞改变飞船运动方向，大步长不穿透。
 *
 * 姿态基约定与 graph-engine 相同：f̂ 机头、û 上、r̂ = f̂×û（右）。
 * 世界系角速度：ω 为世界系向量；杆量目标由调用方折算成世界系 ω*。
 *
 * @module ship-physics
 * @caps ship-physics
 * 用法：const st = ShipPhysics.createState({pos,f,u,r}); 每帧
 * ShipPhysics.step(st, {wTarget:{x,y,z}, thrustDir:{x,y,z}|null,
 * accel:0..1, gravity:{x,y,z}|null}, dt, planets)。planets =
 * [{x,y,z,r}]（世界系球体）。
 */
(function () {
    'use strict';

    /* ---------- 自包含矢量数学 ---------- */
    function v3(x, y, z) { return { x: x, y: y, z: z }; }
    function add(a, b) { return v3(a.x + b.x, a.y + b.y, a.z + b.z); }
    function sub(a, b) { return v3(a.x - b.x, a.y - b.y, a.z - b.z); }
    function scale(a, s) { return v3(a.x * s, a.y * s, a.z * s); }
    function dot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
    function cross(a, b) {
        return v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z,
                  a.x * b.y - a.y * b.x);
    }
    function len(a) { return Math.sqrt(dot(a, a)); }
    function norm(a) {
        var m = len(a) || 1;
        return v3(a.x / m, a.y / m, a.z / m);
    }
    function rotAxis(v, n, phi) {   // Rodrigues 轴角（n 单位向量）
        var c = Math.cos(phi), s = Math.sin(phi);
        var k = cross(n, v), d = dot(n, v);
        return add(add(scale(v, c), scale(k, s)), scale(n, d * (1 - c)));
    }

    /* ---------- 运动法则参数（可迭代调校的调校面） ---------- */
    var W_MAX = 2.5;     // 最大角速度（rad/s）
    var W_TAU = 0.15;    // 角速度惯性时间常数（s）——转向弧线的软硬
    var THRUST = 1.0;    // accel=1 时的加速度（单位/s²）
    var DRAG = 0.9;      // 速度阻尼（1/s）
    var REST_V = 5e-4;   // 速度静噪阈值
    var BOUNCE = 0.35;   // 碰撞恢复系数上限（法向反弹——碰撞改变飞船方向）
    var FRIC = 0.15;     // 碰撞切向摩擦
    var SETTLE = 0.30;   // 轻柔触界：撞击速度低于此值 = 粘住停驻（不着弹）
    var SKIN = 6e-4;     // 贴面接触厚度（停驻支撑/摩擦判定域）
    var GRIP = 8;        // 地面摩擦系数（1/s，停驻时切向止滑）

    function createState(init) {
        init = init || {};
        var f = norm(init.f || v3(0, 0, -1));
        var uRef = Math.abs(f.y) > 0.98 ? v3(0, 0, 1) : v3(0, 1, 0);
        var r = norm(cross(f, uRef));
        var u = norm(cross(r, f));
        return {
            pos: init.pos ? v3(init.pos.x, init.pos.y, init.pos.z)
                          : v3(0, 0, 0),
            vel: init.vel ? v3(init.vel.x, init.vel.y, init.vel.z)
                          : v3(0, 0, 0),
            f: f, u: u, r: r,
            w: v3(0, 0, 0)     // 世界系角速度（rad/s）
        };
    }

    function reortho(st) {   // 姿态基数值防漂移
        st.u = norm(sub(st.u, scale(st.f, dot(st.u, st.f))));
        st.r = norm(cross(st.f, st.u));
    }

    /* 单步积分：st 就地演化。cmd = {
         wTarget: {x,y,z} 世界系目标角速度（rad/s，内部限幅）,
         thrustDir: {x,y,z}|null 单位推力方向（null = 无推力）,
         accel: 0..1 推力幅值系数（可为负 = 反推制动）,
         gravity: {x,y,z}|null 重力场加速度（v2，Outer Wilds 式
         行星重力——调用方按最近星球场强折算，缺省 null = 深空 } */
    function step(st, cmd, dt, planets) {
        cmd = cmd || {};
        dt = Math.min(0.05, Math.max(0, dt)) || 0.016;
        /* L1 角动量：ω 向目标惯性收敛（限幅），绝不瞬变 */
        var wt = cmd.wTarget || v3(0, 0, 0);
        var wl = len(wt);
        if (wl > W_MAX) { wt = scale(wt, W_MAX / wl); }
        var ease = Math.min(1, (dt / W_TAU) || 1);
        st.w = add(st.w, scale(sub(wt, st.w), ease));
        /* L2 姿态刚性旋转 + 再正交化 */
        var wl2 = len(st.w);
        if (wl2 > 1e-9) {
            var ax = scale(st.w, 1 / wl2);
            var phi = Math.min(wl2 * dt, Math.PI - 1e-6);
            st.f = norm(rotAxis(st.f, ax, phi));
            st.u = norm(rotAxis(st.u, ax, phi));
            st.r = norm(rotAxis(st.r, ax, phi));
            reortho(st);
        }
        /* L3 动量：推力（accel 可为负 = 反推制动）+ 重力场（v2）+
           阻尼 + 静噪 + 位移 */
        if (cmd.thrustDir && cmd.accel) {
            st.vel = add(st.vel, scale(cmd.thrustDir,
                                       cmd.accel * THRUST * dt));
        }
        if (cmd.gravity) {
            st.vel = add(st.vel, scale(cmd.gravity, dt));
        }
        st.vel = scale(st.vel, Math.max(0, 1 - DRAG * dt));
        if ((!cmd.accel || !cmd.thrustDir) && len(st.vel) < REST_V) {
            st.vel = v3(0, 0, 0);
        }
        var prev = v3(st.pos.x, st.pos.y, st.pos.z);
        st.pos = add(st.pos, scale(st.vel, dt));
        /* L4 实体约束（v3）：**扫掠球体碰撞**——星球 = 质量无限大的静态
           实体（坐标恒不被碰撞改变），飞船 = 动态实体。prev→new 线段
           与球最早交点处停靠；速度按恢复系数反弹（法向分量反向 ×
           BOUNCE、切向 × (1−FRIC)）——碰撞改变飞船运动方向；大步长
           不穿透（旧单点检测会被高速步长穿心） */
        if (planets) {
            for (var i = 0; i < planets.length; i++) {
                var p = planets[i];
                var pc = v3(p.x, p.y, p.z);
                var seg = sub(st.pos, prev);
                var segLen = len(seg);
                var hit = false;
                if (segLen > 1e-12) {
                    var sd = scale(seg, 1 / segLen);
                    var co = sub(pc, prev);
                    var tca = dot(co, sd);
                    if (tca > -p.r && tca < segLen + p.r) {
                        var d2v = dot(co, co) - tca * tca;
                        if (d2v <= p.r * p.r) {
                            var thc = Math.sqrt(p.r * p.r - d2v);
                            var tHit = tca - thc;
                            if (tHit <= segLen && tHit >= -p.r) {
                                tHit = Math.max(0, Math.min(segLen, tHit));
                                var hp = add(prev, scale(sd, tHit));
                                var n = norm(sub(hp, pc));
                                st.pos = add(pc, scale(n, p.r + 1e-5));
                                var vn = dot(st.vel, n);
                                if (vn < 0) {
                                    /* 恢复系数随撞击速度连续渐变：轻触
                                       （<SETTLE）粘住停驻，重撞按比例
                                       弹开——着陆与弹跳是同一法则的两端 */
                                    var e = BOUNCE * Math.max(0, Math.min(1,
                                        (-vn - SETTLE) / SETTLE));
                                    var vN = scale(n, vn);
                                    var vT = sub(st.vel, vN);
                                    st.vel = sub(scale(vT, 1 - FRIC),
                                                 scale(vN, e));
                                }
                                hit = true;
                            }
                        }
                    }
                }
                if (!hit) {   // 数值兜底：仍嵌在球内则推出（含起始于内）
                    var dd = sub(st.pos, pc);
                    var dl = len(dd) || 1e-9;
                    if (dl < p.r) {
                        var nn = scale(dd, 1 / dl);
                        st.pos = add(pc, scale(nn, p.r));
                        var vn2 = dot(st.vel, nn);
                        if (vn2 < 0) {
                            st.vel = sub(st.vel,
                                scale(nn, vn2 * (1 + BOUNCE)));
                        }
                    }
                }
            }
        }
        /* L4b 贴面停驻（v4）：**着陆不是动作而是状态**——贴面 SKIN 内
           每帧施地面响应：法向支撑（抵消重力向内分量，推力大过重力
           自然离地）+ 摩擦止滑（停在地表不溜）。轻触即止，重撞才弹。 */
        if (planets) {
            for (var j = 0; j < planets.length; j++) {
                var q = planets[j];
                var qc = v3(q.x, q.y, q.z);
                var qd = sub(st.pos, qc);
                var qdl = len(qd) || 1e-9;
                if (qdl > q.r + SKIN) { continue; }
                var qn = scale(qd, 1 / qdl);
                if (qdl < q.r) {   // 贴回壳面
                    st.pos = add(qc, scale(qn, q.r));
                }
                var qvn = dot(st.vel, qn);
                if (qvn < 0) {     // 法向支撑：向内速度归零（重力被地面抵消）
                    st.vel = sub(st.vel, scale(qn, qvn));
                }
                var qvT = sub(st.vel, scale(qn, dot(st.vel, qn)));
                st.vel = sub(st.vel,
                    scale(qvT, Math.min(1, GRIP * dt)));   // 摩擦止滑
            }
        }
        return st;
    }

    window.ShipPhysics = {
        version: 4,
        createState: createState,
        step: step,
        W_MAX: W_MAX,
        W_TAU: W_TAU,
        THRUST: THRUST,
        DRAG: DRAG
    };
})();


/* ==== 内嵌引用结束 WORKS-2276@4 ==== */

/* ==== 内嵌引用开始 WORKS-2277@2 ==== */

/**
 * 图谱飞船·低多边形战机（kg_ship_fighter）：图谱飞船的 3D 网格素材。
 * （MaterialRender 纯渲染契约，3D orbit 素材；被 graph-engine 运行时经
 * @refs 内嵌引用——运行时按飞船姿态/相机关系驱动 renderWorld 把网格画进
 * 真实 3D 场景，素材页则用 render + orbit 拖拽独立查看。）
 *
 * 网格 = 截面环放样低多边形机身（鼻锥/座舱环/中段环/尾环/尾盖，构建期
 * 法线自动外向定向）+ 双面翼/鳍（不剔除背面，画家序自遮挡，着色取
 * |n·L|）。模型空间约定：+z 机头、+y 上、+x 右——与 graph-engine 姿态基
 * （f̂/û/r̂）同构。
 *
 * 两个渲染入口：
 * - render(ctx, w, h, t, orbit)：素材页独立查看——orbit {x,y} = 取景方向
 *   （与节点样式同约定），光源 = orbit.light || 自带缺省；
 * - renderWorld(ctx, opts)：图谱运行时世界管线——opts = {
 *     cx, cy      飞船屏幕中心（px）
 *     px          每模型单位像素数（透视尺寸由运行时按深度折算）
 *     yaw, pitch  取景方向（节点样式同约定：相机在本方向的 +z 处）
 *     light       {x,y,z} 世界同一太阳旋进飞船局部框架
 *     speed       0..1 尾焰强度
 *     occluders   [{x,y,r,depth}] 星球屏圆盘 + 近表面深度（跨物体遮挡）
 *     depth       飞船中心相机深度 }。
 * 铁律：纯渲染（不监听/不碰 DOM/不排定时器）。
 *
 * @caps graph-ship
 * 任何项目可 MaterialRender.attach(canvas, 'kg_ship_fighter', {orbit:true}) 引用。
 */
(function () {
    'use strict';

    /* ---------- 网格（构建一次）—— Outer Wilds 哈斯人飞船式 ----------
       方舱机身（矩形截面环放样）+ 橙纹 + 深色座舱罩 + 三条着陆腿
       （双面，落地可见）+ 尾部引擎喷口。模型空间：+z 机头、+y 上、+x 右 */
    var verts = [], faces = [];
    function addV(p) { verts.push(p); return verts.length - 1; }
    function addFace(a, b, c, col, two) {
        faces.push({ a: a, b: b, c: c, col: col, two: two === true });
    }
    function ring(z, rT, rS, rB) {
        return [addV([0, rT, z]), addV([rS, 0, z]),
                addV([0, -rB, z]), addV([-rS, 0, z])];
    }
    var BODY = [232, 226, 208], STRIPE = [222, 128, 58],
        GLASS = [38, 62, 104], ENGINE = [70, 78, 96], LEG = [96, 92, 84];
    var nose = addV([0, 0.03, 1.02]);
    var r1 = ring(0.40, 0.17, 0.27, 0.15);
    var r2 = ring(-0.15, 0.19, 0.31, 0.17);
    var r3 = ring(-0.72, 0.15, 0.25, 0.15);
    var tail = addV([0, 0.01, -0.82]);
    var qi, qj;
    function quad(ra, rb, col) {
        for (qi = 0; qi < 4; qi++) {
            qj = (qi + 1) % 4;
            addFace(ra[qi], rb[qi], rb[qj], col);
            addFace(ra[qi], rb[qj], ra[qj], col);
        }
    }
    var fi;
    for (fi = 0; fi < 4; fi++) {   // 鼻锥（顶部两瓣 = 座舱罩玻璃）
        qj = (fi + 1) % 4;
        addFace(nose, r1[fi], r1[qj], fi <= 1 ? GLASS : BODY);
    }
    quad(r1, r2, STRIPE);           // 中段橙纹带
    quad(r2, r3, BODY);
    for (fi = 0; fi < 4; fi++) {   // 尾盖（引擎暗色）
        qj = (fi + 1) % 4;
        addFace(tail, r3[qj], r3[fi], ENGINE);
    }
    /* 三条着陆腿：舱体两侧前 + 尾部，斜向外下（双面平板，落地姿态可见） */
    var hipF = r2[1], hipF2 = r2[3], hipB = r3[1], hipB2 = r3[3];
    var legFL = addV([-0.40, -0.30, -0.30]), legFR = addV([0.40, -0.30, -0.30]);
    var legBL = addV([-0.30, -0.30, -0.78]), legBR = addV([0.30, -0.30, -0.78]);
    var legTipF = addV([0, -0.30, -0.42]);
    addFace(hipF, legFR, legTipF, LEG, true);
    addFace(hipF2, legTipF, legFL, LEG, true);
    addFace(hipB, legBR, legBL, LEG, true);
    /* 背鳍（小） */
    addFace(addV([0, 0.16, -0.10]), addV([0, 0.42, -0.62]),
            addV([0, 0.07, -0.72]), STRIPE, true);
    for (fi = 0; fi < faces.length; fi++) {   // 法线自动外向定向 + 缓存
        var fc = faces[fi];
        var a = verts[fc.a], b = verts[fc.b], c = verts[fc.c];
        var cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3,
            cz = (a[2] + b[2] + c[2]) / 3;
        var nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
        var ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
        var nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (!fc.two && nx * cx + ny * cy + nz * cz < 0) {
            var tmp = fc.b; fc.b = fc.c; fc.c = tmp;
            nx = -nx; ny = -ny; nz = -nz;
        }
        var m = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        fc.n = [nx / m, ny / m, nz / m];
        fc.ctr = [cx, cy, cz];
        fc.j = ((fi * 31 + 17) % 9) / 9;   // 逐面微色差
    }
    var TAIL = [0, 0, -0.85];

    function rotY(p, a) {
        var c = Math.cos(a), s = Math.sin(a);
        return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
    }
    function rotX(p, a) {
        var c = Math.cos(a), s = Math.sin(a);
        return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
    }
    function shade(n, light, fc) {
        /* n = 模型（局部）系法线；light = 局部系太阳方向（运行时把世界
           同一太阳旋进本船局部框架后传入）——世界一致着色 */
        var lx = light ? light.x : -0.45, ly = light ? light.y : 0.62,
            lz = light ? light.z : 0.64;
        var d = fc.two
            ? Math.abs(n[0] * lx + n[1] * ly + n[2] * lz)
            : Math.max(0, n[0] * lx + n[1] * ly + n[2] * lz);
        var k = (0.55 + 0.45 * d) * (0.92 + 0.16 * fc.j);
        return 'rgb(' + Math.round(fc.col[0] * k) + ','
            + Math.round(fc.col[1] * k) + ',' + Math.round(fc.col[2] * k) + ')';
    }

    /* 共享绘制核心：把网格按取景角画进 (cx,cy)、px = 每模型单位像素。
       occluders = [{x,y,r,depth}]（depth < 本体深度的圆盘遮挡面）。 */
    function drawMesh(ctx, cx, cy, px, yaw, pitch, light, occluders, depth,
                      speed) {
        var q = [], i;
        for (i = 0; i < verts.length; i++) {
            var v = rotX(rotY(verts[i], yaw), pitch);
            q.push([cx + v[0] * px, cy - v[1] * px, v[2]]);
        }
        var nv = [], order = [];
        for (i = 0; i < faces.length; i++) {
            var fc = faces[i];
            var qa = q[fc.a], qb = q[fc.b], qc = q[fc.c];
            if (qa[2] < 0 || qb[2] < 0 || qc[2] < 0) { continue; }
            var n = rotX(rotY(fc.n, yaw), pitch);
            if (!fc.two && n[2] <= 0) { continue; }   // 背面剔除
            var ctr = [(qa[0] + qb[0] + qc[0]) / 3,
                       (qa[1] + qb[1] + qc[1]) / 3,
                       (qa[2] + qb[2] + qc[2]) / 3];
            var blocked = false;
            if (occluders) {
                for (var k = 0; k < occluders.length; k++) {
                    var oc = occluders[k];
                    if (oc.depth == null || oc.depth >= depth - 1e-6) {
                        continue;
                    }
                    var dx = ctr[0] - oc.x, dy = ctr[1] - oc.y;
                    if (dx * dx + dy * dy < oc.r * oc.r) {
                        blocked = true; break;
                    }
                }
            }
            if (blocked) { continue; }
            order.push({ fc: fc, qa: qa, qb: qb, qc: qc, z: ctr[2] });
        }
        order.sort(function (a, b) { return a.z - b.z; });   // 远→近
        ctx.save();
        ctx.lineJoin = 'round';
        for (i = 0; i < order.length; i++) {
            var it = order[i];
            ctx.beginPath();
            ctx.moveTo(it.qa[0], it.qa[1]);
            ctx.lineTo(it.qb[0], it.qb[1]);
            ctx.lineTo(it.qc[0], it.qc[1]);
            ctx.closePath();
            ctx.fillStyle = shade(it.fc.n, light, it.fc);
            ctx.fill();
            ctx.strokeStyle = 'rgba(15,23,42,0.35)';
            ctx.lineWidth = 1;
            ctx.stroke();
        }
        /* 尾焰：speed 0..1（0.12 起常亮微光，背光可读） */
        var tv = rotX(rotY(TAIL, yaw), pitch);
        var tx = cx + tv[0] * px, ty = cy - tv[1] * px;
        var flame = Math.max(0.12, Math.min(1, speed || 0));
        var rad = px * (0.5 + 0.5 * Math.min(1, speed || 0));
        var g = ctx.createRadialGradient(tx, ty, rad * 0.15, tx, ty, rad);
        g.addColorStop(0, 'rgba(251,146,60,'
            + (0.12 + 0.5 * flame).toFixed(3) + ')');
        g.addColorStop(0.5, 'rgba(251,146,60,'
            + (0.2 * flame).toFixed(3) + ')');
        g.addColorStop(1, 'rgba(251,146,60,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(tx, ty, rad, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    MaterialRender.register({
        id: 'kg_ship_fighter',
        name: '图谱飞船·低多边形战机',
        width: 512,
        height: 512,
        orbit: true,
        render: function (ctx, w, h, t, orbit) {
            var oy = (orbit && orbit.y) || 0;
            var ox = (orbit && orbit.x) || 0;
            /* 独立页缺省光 = 视系常量，反旋转进局部系（与运行时同一着色系） */
            var li = rotY(rotX([-0.45, 0.62, 0.64], -ox), -oy);
            var light = (orbit && orbit.light)
                ? { x: orbit.light.x, y: orbit.light.y, z: orbit.light.z }
                : { x: li[0], y: li[1], z: li[2] };
            drawMesh(ctx, w / 2, h / 2, Math.min(w, h) * 0.42,
                     oy, ox, light, null, 0, 0);
        },
        /* 图谱运行时世界管线入口（R9）：运行时提供屏幕中心/比例/取景
           角/局部光/遮挡圆盘，网格画进真实 3D 场景 */
        renderWorld: function (ctx, opts) {
            opts = opts || {};
            drawMesh(ctx, opts.cx || 0, opts.cy || 0, opts.px || 10,
                     opts.yaw || 0, opts.pitch || 0, opts.light || null,
                     opts.occluders || null, opts.depth || 0, opts.speed || 0);
        }
    });
})();


/* ==== 内嵌引用结束 WORKS-2277@2 ==== */

/* ==== 内嵌引用开始 WORKS-2184@2 ==== */

/**
 * 图谱节点·低多边形球：3D 低多边形风格的图谱（N 编号）节点皮肤素材
 * （MaterialRender 纯渲染契约，3D orbit 素材，V29《低多边形苹果》同款技法）。
 *
 * 经纬网格球体 + 画家算法 + 单光源平光着色，逐面微色差呈现低多边形拼色
 * 观感。声明 orbit:true —— 素材页单指拖动即可旋转查看细节；不声明
 * timeline（静止，不随时间自转）。
 *
 * 图谱契约（2026-09-13 v10 运行时）：图谱运行时（graph-engine）以
 * **精确取景**方式驱动本素材——render(ctx,w,h,t,{x,y}) 的 {x,y} 是要
 * 看向这个球的**局部视角方向**（pitch/yaw，相机在该方向上的球外沿 +z
 * 观察），不再是「固定俯视角」。节点朝向由运行时按各节点世界固定朝向给出，
 * 光源可经 orbit.light = {x,y,z}（单位向量，已旋进本节点局部框架的世界
 * 同一太阳）传入，缺省回退自带 LIGHT 常量。单独打开素材页时 orbit {x,y}
 * 来自用户拖拽，行为不变。
 *
 * 本素材是平台 P 文档图谱投影与 N 图谱的缺省节点样式（embed_graph
 * _GRAPH_PROJ_DEFAULT_STYLE）；任何项目可
 * MaterialRender.attach(canvas, 'kg_node_lowpoly', {orbit:true}) 引用。
 */
(function () {
    'use strict';
    var LAT = 8, LON = 12;      // 网格密度（低多边形观感）
    var BASE = [96, 150, 246];  // 面基色（蓝，配图谱深底）

    // 单位球经纬网格顶点
    var verts = [];
    var i, j;
    for (i = 0; i <= LAT; i++) {
        var phi = -Math.PI / 2 + (i / LAT) * Math.PI;
        for (j = 0; j < LON; j++) {
            var th = (j / LON) * Math.PI * 2;
            verts.push([
                Math.cos(phi) * Math.cos(th),
                Math.sin(phi),
                Math.cos(phi) * Math.sin(th)
            ]);
        }
    }
    function vAt(a, b) { return verts[a * LON + ((b % LON + LON) % LON)]; }

    // 三角面 + 逐面色差种子（低多边形拼色感）
    var faces = [];
    function seed(a, b) { return ((a * 31 + b * 17) % 9) / 9; }
    for (i = 0; i < LAT; i++) {
        for (j = 0; j < LON; j++) {
            var k = (j + 1) % LON;
            faces.push({ v: [vAt(i, j), vAt(i + 1, j), vAt(i + 1, k)], s: seed(i, j) });
            faces.push({ v: [vAt(i, j), vAt(i + 1, k), vAt(i, k)], s: seed(i, k) });
        }
    }

    function normalize(v) {
        var m = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
        return [v[0] / m, v[1] / m, v[2] / m];
    }
    var LIGHT = normalize([-0.45, 0.62, 0.64]);   // 缺省单方向光（左上前方）

    function rotY(p, a) {
        var c = Math.cos(a), s = Math.sin(a);
        return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
    }
    function rotX(p, a) {
        var c = Math.cos(a), s = Math.sin(a);
        return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
    }
    function facetColor(n, sd, light) {
        var d = Math.max(0, n[0] * light[0] + n[1] * light[1] + n[2] * light[2]);
        var k = (0.34 + 0.66 * d) * (0.92 + 0.16 * sd);   // 环境 + 漫反射 + 面差
        return 'rgb(' + Math.round(BASE[0] * k) + ',' +
               Math.round(BASE[1] * k) + ',' +
               Math.round(BASE[2] * k) + ')';
    }

    MaterialRender.register({
        id: 'kg_node_lowpoly',
        name: '图谱节点·低多边形球',
        width: 512,
        height: 512,
        orbit: true,
        render: function (ctx, w, h, t, orbit) {
            var s = Math.min(w, h);
            var cx = w / 2, cy = h / 2, R = s * 0.46;
            var oy = (orbit && orbit.y) || 0;
            var ox = (orbit && orbit.x) || 0;
            var light = (orbit && orbit.light)
                ? [orbit.light.x, orbit.light.y, orbit.light.z]
                : LIGHT;

            // 画家算法：按面平均 z 从远到近；法线用旋转后顶点叉积
            var order = [];
            for (var f2 = 0; f2 < faces.length; f2++) {
                var fv = faces[f2].v;
                var z = 0, rp = [];
                for (var q = 0; q < 3; q++) {
                    var rpq = rotX(rotY(fv[q], oy), ox);
                    rp.push(rpq);
                    z += rpq[2];
                }
                order.push({ fi: f2, z: z / 3, rp: rp });
            }
            order.sort(function (a, b) { return a.z - b.z; });
            for (var o = 0; o < order.length; o++) {
                var it = order[o];
                var a = it.rp[0], b = it.rp[1], c = it.rp[2];
                // 背面剔除：视线方向（+z 朝观察者）正面法线 nz > 0
                var nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
                var ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
                var nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                if (nz <= 0) continue;
                ctx.beginPath();
                ctx.moveTo(cx + a[0] * R, cy - a[1] * R);
                ctx.lineTo(cx + b[0] * R, cy - b[1] * R);
                ctx.lineTo(cx + c[0] * R, cy - c[1] * R);
                ctx.closePath();
                ctx.fillStyle = facetColor(normalize([nx, ny, nz]), faces[it.fi].s, light);
                ctx.fill();
            }
        }
    });
})();


/* ==== 内嵌引用结束 WORKS-2184@2 ==== */

/* ==== 图谱样式定格（背景注册后 latest() 易主，样式须先取） ==== */
var __GRAPH_STYLE_DEF__ = (typeof MaterialRender !== 'undefined' && MaterialRender.latest) ? MaterialRender.latest() : null;

/* ==== 内嵌引用开始 WORKS-2213@2 ==== */

/**
 * 荧光星点天幕：内视全天球星点背景素材（V2212《荧光星点球》的内视姊妹件——
 * 同一个 seed、同一套 240 个星点与同一种硬核+短光晕画法，只换投影：观察者在
 * 球心，星星贴在包围球内壁，任何方向转头都可见）。
 *
 * 与 V2212 的外视球（站在球外看一个球）不同，本素材把人放在球心：星点发散
 * 投影铺满整个画布（k = F/z，z>0 的半球），视野边缘的星淡出而不是糊在边上；
 * 拖动旋转 = 在球内转头环顾（orbit {x,y} 直接转视角，无内置俯仰）。距离语义：
 * 所有星等距（无穷远），尺寸不随推拉缩放——它是「环境天幕」，铺在任何场景
 * 最底层当作包住整个活动范围的星空（比人能走到的最远边界还远）。整体星点
 * 经 SIZE_K/DIM_K 缩小调暗，读作远方细针而不是近处灯珠。图谱
 * background_ref 背景通道与 Palette 宿主都按此约定驱动；任何项目也可
 * MaterialRender.attach(canvas, 'glow_dots_skydome', {orbit:true}) 引用。
 * 透明底：星与星之间不铺色，宿主底色自行衬托。
 */
(function () {
    'use strict';
    var N = 240;                // 星点数量（与 V2212 同 seed 同点集）
    var TAU = Math.PI * 2;
    var SIZE_K = 0.62;          // 远处观感：星点整体缩小（细小针尖）
    var DIM_K = 0.6;            // 远处观感：整体调暗（越远越淡）

    // 确定性伪随机（LCG）：布局跨帧稳定，帧间不闪烁
    var seed = 20260912;
    function rnd() {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    }

    // 单位球面均匀撒点（Marsaglia 法）+ 逐点大小/亮度（与 V2212 逐行一致）
    var dots = [];
    for (var i = 0; i < N; i++) {
        var x, y, m;
        do {
            x = rnd() * 2 - 1;
            y = rnd() * 2 - 1;
            m = x * x + y * y;
        } while (m >= 1 || m === 0);
        var s = 2 * Math.sqrt(1 - m);
        dots.push({
            x: x * s,
            y: y * s,
            z: 1 - 2 * m,
            r: 0.7 + rnd() * rnd() * 2.6,          // 点径：大量微点、少数亮星
            b: 0.5 + rnd() * 0.5                   // 静态亮度差（免得一片均匀）
        });
    }

    function rotY(p, a) {
        var c = Math.cos(a), s = Math.sin(a);
        return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
    }
    function rotX(p, a) {
        var c = Math.cos(a), s = Math.sin(a);
        return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
    }

    function drawStar(ctx, sx, sy, r, a) {
        // 硬核：高对比实心小点（精确点光源的「针尖」感来源）
        ctx.fillStyle = 'rgba(255,255,255,' + Math.min(1, a * 1.6).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(0.5, r * 0.55), 0, TAU);
        ctx.fill();
        // 紧贴核心的短促光晕，快速衰减不糊成斑
        var g = ctx.createRadialGradient(sx, sy, r * 0.4, sx, sy, r * 3);
        g.addColorStop(0, 'rgba(255,255,255,' + (a * 0.75).toFixed(3) + ')');
        g.addColorStop(0.45, 'rgba(255,255,255,' + (a * 0.28).toFixed(3) + ')');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(sx, sy, r * 3, 0, TAU);
        ctx.fill();
    }

    MaterialRender.register({
        id: 'glow_dots_skydome',
        name: '荧光星点天幕',
        width: 1024,
        height: 768,
        orbit: true,
        render: function (ctx, w, h, t, orbit) {
            var cx = w / 2, cy = h / 2;
            var F = Math.min(w, h) * 0.5;      // 焦距：z=1 的星落在半幅画幅处
            var oy = (orbit && orbit.y) || 0;
            var ox = (orbit && orbit.x) || 0;

            ctx.save();
            ctx.globalCompositeOperation = 'lighter';
            for (var i = 0; i < dots.length; i++) {
                var d = dots[i];
                var p = rotX(rotY([d.x, d.y, d.z], oy), ox);
                var z = p[2];
                if (z <= 0.08) { continue; }           // 视野背后
                var k = F / z;
                if (k > F * 12) { continue; }          // 贴地平线，已出画且巨大
                // 靠近视野边缘的星按深度淡出（发散投影会把它们拉成弧）
                var fade = Math.min(1, (z - 0.08) / 0.30);
                drawStar(ctx, cx + p[0] * k, cy - p[1] * k,
                         d.r * SIZE_K, d.b * DIM_K * fade);
            }
            ctx.restore();
        }
    });
})();


/* ==== 内嵌引用结束 WORKS-2213@2 ==== */

/* ==== 图谱声明（kg 数据为发布时快照，迭代图谱 = 重发声明） ==== */
var __GRAPH_DECL__ = {"data_ref":"P2176_V0","style_ref":"V2184_V0","background_ref":"V2213_V0","layout":{"type":"force","seed":7},"kg":{"nodes":[{"ref":"WORKS-2488_V16"},{"ref":"WORKS-1316_V0"},{"ref":"WORKS-1315_V0"},{"ref":"WORKS-1304_V0"},{"ref":"WORKS-1232_V0"},{"ref":"WORKS-1379_V0"},{"ref":"WORKS-1380_V0"}],"edges":[{"from":"WORKS-2488_V16","to":"WORKS-1316_V0","label":"迭代总账"},{"from":"WORKS-2488_V16","to":"WORKS-1380_V0","label":"收录标准"},{"from":"WORKS-2488_V16","to":"WORKS-1315_V0","label":"游戏发布"},{"from":"WORKS-2488_V16","to":"WORKS-1304_V0","label":"发布手册"},{"from":"WORKS-2488_V16","to":"WORKS-1232_V0","label":"开发指南"},{"from":"WORKS-2488_V16","to":"WORKS-1379_V0","label":"棋盘指导"},{"from":"WORKS-1316_V0","to":"WORKS-1315_V0","label":"迭代记录"},{"from":"WORKS-1380_V0","to":"WORKS-1316_V0","label":"收录治理"},{"from":"WORKS-1315_V0","to":"WORKS-1232_V0","label":"引用指南"},{"from":"WORKS-1379_V0","to":"WORKS-1315_V0","label":"棋盘发布"}]},"physics_ref":"Z2276","ship_ref":"V2277"};
MaterialRender.register(window.GraphRuntime.buildGraphDef(
    __GRAPH_DECL__,
    (typeof __GRAPH_STYLE_DEF__ !== 'undefined')
        ? __GRAPH_STYLE_DEF__ : null,
    (typeof MaterialRender !== 'undefined' && MaterialRender.latest)
        ? MaterialRender.latest() : null));
/* ==== 原作品代码结束 ==== */

    var S = { ctx: null, wrap: null, canvas: null, g: null, raf: 0,
              t0: 0, orbit: { x: 0, y: -0.35 }, drag: null, card: null };

    function draw(now) {
        if (!S.g || !mat) return;
        var t = 0;
        if (mat.timeline && mat.period) {
            t = ((now - S.t0) / 1000) % mat.period;
        }
        try {
            mat.render(S.g, S.canvas.width, S.canvas.height, t, S.orbit);
        } catch (e) {
            console.warn('[compat] render:', e);
        }
        if (mat.timeline) {
            S.raf = requestAnimationFrame(draw);
        }
    }
    function layout() {
        if (!S.wrap || !S.canvas) return;
        var vw = S.ctx.stage.clientWidth || 512;
        var vh = S.ctx.stage.clientHeight || 512;
        var s = Math.min(vw / S.canvas.width, vh / S.canvas.height, 2);
        S.canvas.style.width = Math.round(S.canvas.width * s) + 'px';
        S.canvas.style.height = Math.round(S.canvas.height * s) + 'px';
    }
    function mount(ctx) {
        S.ctx = ctx;
        S.wrap = document.createElement('div');
        S.wrap.setAttribute('data-rg-owned', '1');
        S.wrap.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;'
            + 'justify-content:center;background:#101418;overflow:hidden;'
            + 'touch-action:none;';
        ctx.stage.appendChild(S.wrap);
        if (!mat || typeof mat.render !== 'function') {
            _card(S.wrap, "站内迭代知识库图谱", ['该素材未声明 MaterialRender 渲染契约，无法预览。', '素材由引用方作品内嵌使用（兼容装载层）。']);
            return;
        }
        S.canvas = document.createElement('canvas');
        S.canvas.setAttribute('data-rg-owned', '1');
        S.canvas.width = mat.width || 512;
        S.canvas.height = mat.height || 512;
        S.g = S.canvas.getContext('2d');
        S.wrap.appendChild(S.canvas);
        if (mat.orbit) {
            S.wrap.addEventListener('pointerdown', function (ev) {
                S.drag = { x: ev.clientX, y: ev.clientY, ox: S.orbit.x, oy: S.orbit.y };
            });
            S.wrap.addEventListener('pointermove', function (ev) {
                if (!S.drag) return;
                S.orbit.x = Math.max(-Math.PI, Math.min(Math.PI,
                    S.drag.ox + (ev.clientX - S.drag.x) * 0.008));
                S.orbit.y = Math.max(-1.4, Math.min(1.4,
                    S.drag.oy + (ev.clientY - S.drag.y) * 0.008));
                if (!mat.timeline) draw(performance.now());
            });
            var stop = function () { S.drag = null; };
            S.wrap.addEventListener('pointerup', stop);
            S.wrap.addEventListener('pointercancel', stop);
        }
        ctx.onBounds(layout);
        S.t0 = performance.now();
        layout();
        draw(performance.now());
    }
    function destroy() {
        if (S.raf) cancelAnimationFrame(S.raf);
        if (S.wrap && S.wrap.parentNode) S.wrap.parentNode.removeChild(S.wrap);
    }
    return { mount: mount, destroy: destroy };
})());