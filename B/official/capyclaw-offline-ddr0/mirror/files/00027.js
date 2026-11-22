/* 演示宿主：声明引用《作品代码图编辑器》，mount 即打开自己代码的结构图。
 *
 * 装配两通道：①平台预载（caps_suite 投影 → ctx.caps，详情/新列表面）；
 * ②自举兜底——若打开路径的 item 投影缺 caps_suite，按自家编号与版本号
 * 调下发端点（/api/caps/<id>/<v>.js，声明仍在自家正文，端点自行过可见性
 * 闸），经 execWorkScript 单一入口装载后装配。两通道等价，不改写平台面。 */
Work.register({
    mount: function (ctx) {
        function launch() {
            var map = ctx.caps && ctx.caps('codeeditor');
            var ed = map && map.codeeditor;
            if (ed && ed.open) {
                ed.open({ title: '演示宿主' });
                return;
            }
            selfLoad();
        }
        function selfLoad() {
            var id = (ctx.work && ctx.work.id) || 2454;
            var v = Math.round(ctx.version) || 1;
            var url = '/api/caps/' + id + '/' + v + '.js';
            var run = (window.execWorkScript
                       ? window.execWorkScript(url)
                       : Promise.reject(new Error('execWorkScript 不可用')));
            run.then(function () {
                var map2 = (window.WorkCaps && window.WorkCaps.mount)
                    ? window.WorkCaps.mount('codeeditor', ctx) : null;
                var ed2 = map2 && map2.codeeditor;
                if (ed2 && ed2.open) {
                    ed2.open({ title: '演示宿主' });
                    return;
                }
                fail('能力套件已下发但装配失败（WorkCaps.mount 无 codeeditor）');
            }).catch(function (err) {
                fail('能力套件未装载（caps-decl 声明失效或未下发）：'
                    + ((err && err.message) || err));
            });
        }
        function fail(msg) {
            var d = document.createElement('div');
            d.style.cssText = 'position:absolute;inset:0;display:flex;'
                + 'align-items:center;justify-content:center;color:#f87171;'
                + 'background:#0b0f14;font-size:15px;padding:20px;'
                + 'text-align:center;';
            d.textContent = msg;
            ctx.stage.appendChild(d);
        }
        launch();
    },
});

