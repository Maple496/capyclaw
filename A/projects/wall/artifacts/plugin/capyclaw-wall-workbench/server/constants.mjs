/** 墙的稳定常量（relay/routes/tests 共用，避免循环 import）。 */

/* standalone（仅开发/调试）默认端口；embedded 形态挂宿主路由，不监听端口。 */
export const DEFAULT_PORT = 39319

/** 工作台静态页（白名单，杜绝路径穿越；相对 ui/）。 */
export const WALL_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}