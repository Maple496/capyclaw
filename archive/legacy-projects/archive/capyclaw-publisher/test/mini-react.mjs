/**
 * 极小的 React 替身：只为客户端契约测试服务。
 *
 * 支持函数组件、useState / useEffect / useRef / useCallback / useMemo；
 * setState 会同步重渲染，effect 在渲染后执行（依赖变化才重跑）。
 * 导出的 React 是一个门面，把调用转发给「当前正在渲染的实例」。
 */
let current = null

function createElement(type, ownProps, ...children) {
  const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false)
  const resolved = { ...(ownProps || {}) }
  if (flat.length > 0) resolved.children = flat.length === 1 ? flat[0] : flat
  if (typeof type === 'function') return type(resolved)
  return { type, props: resolved, children: flat }
}

const depsChanged = (deps, previousDeps) => {
  if (!previousDeps || !deps) return true
  if (deps.length !== previousDeps.length) return true
  return deps.some((value, index) => !Object.is(value, previousDeps[index]))
}

export const React = {
  createElement,
  Fragment: 'Fragment',
  useState(initial) {
    assertInstance('useState')
    return current.useState(initial)
  },
  useEffect(fn, deps) {
    assertInstance('useEffect')
    return current.useEffect(fn, deps)
  },
  useRef(initial) {
    assertInstance('useRef')
    return current.useRef(initial)
  },
  useCallback(fn, deps) {
    assertInstance('useCallback')
    return current.useCallback(fn, deps)
  },
  useMemo(fn, deps) {
    assertInstance('useMemo')
    return current.useMemo(fn, deps)
  },
}

function assertInstance(name) {
  if (!current) throw new Error(`${name} 只能在组件渲染期间调用`)
}

/** 挂载一个组件，返回 { tree, rerender, unmount }。 */
export function mount(component, props) {
  const hooks = []
  const inst = { cursor: 0, effects: [] }

  const instance = {
    createElement: (...args) => createElement(...args),
    useState(initial) {
      const slot = inst.cursor++
      if (!(slot in hooks)) hooks[slot] = { value: typeof initial === 'function' ? initial() : initial }
      const holder = hooks[slot]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(holder.value) : next
        if (Object.is(value, holder.value)) return
        holder.value = value
        run()
      }
      return [holder.value, setState]
    },
    useEffect(fn, deps) {
      const slot = inst.cursor++
      const previous = hooks[slot]
      if (previous && !depsChanged(deps, previous.deps)) return
      hooks[slot] = { deps, cleanup: previous ? previous.cleanup : null }
      inst.effects.push(() => {
        const entry = hooks[slot]
        if (entry && typeof entry.cleanup === 'function') entry.cleanup()
        const cleanup = fn()
        if (entry) entry.cleanup = typeof cleanup === 'function' ? cleanup : null
      })
    },
    useRef(initial) {
      const slot = inst.cursor++
      if (!(slot in hooks)) hooks[slot] = { current: initial === undefined ? null : initial }
      return hooks[slot]
    },
    useCallback(fn, deps) {
      const slot = inst.cursor++
      const previous = hooks[slot]
      if (previous && !depsChanged(deps, previous.deps)) return previous.fn
      hooks[slot] = { fn, deps }
      return fn
    },
    useMemo(fn, deps) {
      const slot = inst.cursor++
      const previous = hooks[slot]
      if (previous && !depsChanged(deps, previous.deps)) return previous.value
      const value = fn()
      hooks[slot] = { value, deps }
      return value
    },
  }

  let tree = null

  function run() {
    const previousContext = current
    current = instance
    inst.cursor = 0
    const effects = []
    inst.effects = effects
    try {
      tree = component(props)
    } finally {
      current = previousContext
    }
    for (const effect of effects) {
      current = instance
      try {
        effect()
      } finally {
        current = previousContext
      }
    }
    return tree
  }

  run()

  return {
    get tree() {
      return tree
    },
    rerender: run,
    unmount() {
      for (const hook of hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
      }
    },
  }
}

/** 在渲染树里按谓词找元素（后序深度优先）。 */
export function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.children) findAll(node.children, predicate, out)
  return out
}

/** 收集渲染树里的纯文本。 */
export function textOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) textOf(child, out)
    return out
  }
  if (node.children) textOf(node.children, out)
  return out
}

/** 找按钮（按可见文字）。 */
export function findButton(node, text) {
  return findAll(node, (element) => element.type === 'button' && textOf(element).join(' ').includes(text))[0]
}

/** 找带 onDrop 的拖拽区。 */
export function findDropZone(node) {
  return findAll(node, (element) => element.props && typeof element.props.onDrop === 'function')[0]
}

/** 把挂起的 promise 微任务跑完（客户端用 await fetch）。 */
export async function flush(times = 6) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}
