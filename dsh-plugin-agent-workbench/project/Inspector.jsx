import React from 'react'
import {
  ArrowLeft, Check, ChevronDown, ChevronRight, FileCode2, FileImage, FileJson2, Files,
  FileText, Folder, FolderOpen, GitBranch, GitCommitHorizontal, GitCompareArrows,
  Maximize2, RefreshCw, WrapText, X,
} from 'lucide-react'
import './inspector.css'

const Source = React.createContext(null)

function useInspection(action, path = '') {
  const { request, projectId, revision, refreshKey } = React.useContext(Source)
  const [state, setState] = React.useState({})
  React.useEffect(() => {
    let live = true
    // Keep mounted folder rows while refreshing, so expanded descendants stay open.
    if (action !== 'list') setState({})
    request.current('inspect', { projectId, action, path }).then(
      data => { if (live) setState({ data }) },
      error => { if (live) setState({ error: error.message || '加载失败，请重试' }) },
    )
    return () => { live = false }
  }, [request, projectId, action, path, revision, refreshKey])
  return state
}

function Notice({ error, children }) {
  return <div className="wb-inspect-notice" role={error ? 'alert' : 'status'}>{error || children || '读取中…'}</div>
}

function Tool({ name, icon: Icon, onClick, ...attrs }) {
  return <button className="wb-inspect-tool" title={name} aria-label={name} onClick={onClick} {...attrs}>
    <Icon size={15} />
  </button>
}

function DocumentIcon({ name }) {
  if (/\.(?:js|ts|jsx|tsx|mjs|py|java|rs|css|go|html|vue|svelte)$/i.test(name)) return <FileCode2 size={15} />
  if (/\.(?:json|jsonl|ya?ml|toml)$/i.test(name)) return <FileJson2 size={15} />
  if (/\.(?:png|gif|webp|jpe?g|svg)$/i.test(name)) return <FileImage size={15} />
  return <FileText size={15} />
}

function FolderRow({ name, path = '', depth = 0, select }) {
  const [open, toggle] = React.useState(!path)
  const Indicator = open ? ChevronDown : ChevronRight
  const Icon = open ? FolderOpen : Folder
  return <>
    <button className="wb-inspect-row wb-inspect-folder" style={{ '--wb-indent': depth }}
      title={path || name} aria-expanded={open} onClick={() => toggle(!open)}>
      <Indicator size={13} /><Icon size={15} /><span>{name}</span>
    </button>
    {open && <Directory path={path} depth={depth + 1} select={select} />}
  </>
}

function Directory({ path, depth, select }) {
  const { data, error } = useInspection('list', path)
  if (!data) return <Notice error={error} />
  if (!data.entries.length) return <Notice>无可预览的文件</Notice>
  return <>
    {data.entries.map(({ name, folder }) => {
      const rel = path ? path + '/' + name : name
      return folder
        ? <FolderRow key={name} name={name} path={rel} depth={depth} select={select} />
        : <button key={name} className="wb-inspect-row wb-inspect-file" style={{ '--wb-indent': depth }}
            title={rel} onClick={() => select(rel)}>
            <DocumentIcon name={name} /><span>{name}</span>
          </button>
    })}
    {data.limited && <Notice>此目录仅显示前 {data.entries.length} 项</Notice>}
  </>
}

const labels = { A: '新增', D: '删除', M: '修改', U: '冲突', T: '类型变更', '?': '未跟踪' }
function Change({ change, select }) {
  const path = change.path
  const prefix = path.slice(0, path.lastIndexOf('/') + 1)
  const state = change.untracked ? '?' : change.modified || change.staged
  const status = [
    change.staged && '已暂存 · ' + labels[change.staged],
    change.modified && '工作区 · ' + labels[change.modified],
    change.untracked && '未跟踪',
  ].filter(Boolean).join('，')
  return <button className="wb-inspect-row wb-inspect-change" title={path + ' · ' + status}
    aria-label={path + ' ' + status} onClick={() => select(path)}>
    <DocumentIcon name={path} />
    <span>{path.slice(prefix.length)}</span>
    <small>{prefix}</small>
    {change.staged && <Check size={12} aria-label="已暂存" />}
    <b data-change={state}>{state}</b>
  </button>
}

function Changes({ select }) {
  const { data, error } = useInspection('git')
  if (!data) return <Notice error={error} />
  if (!data.repository) return <Notice>此目录不是 Git 仓库根目录。请选择仓库或工作树根目录查看变更。</Notice>
  return <>
    <div className="wb-inspect-branch" title={data.branch}><GitBranch size={15} /><span>{data.branch}</span></div>
    <h4>文件变更 <span>{data.count}</span></h4>
    {data.changes.map(c => <Change key={c.path} change={c} select={select} />)}
    {!data.count && !data.hidden && <Notice>工作区没有变更</Notice>}
    {data.hidden > 0 && <Notice>已隐藏 {data.hidden} 项受保护的路径</Notice>}
    {data.count > data.changes.length && <Notice>仅显示前 {data.changes.length} 项</Notice>}
    <h4>最近提交</h4>
    {data.commits.map(({ hash, subject }) => <div className="wb-inspect-commit" key={hash} title={subject}>
      <GitCommitHorizontal size={15} /><span>{subject}</span><code>{hash}</code>
    </div>)}
    {!data.commits.length && <Notice>暂无提交</Notice>}
  </>
}

function diffClass(line) {
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('index ') || line.startsWith('diff --')) return 'meta'
  if (line.startsWith('+')) return 'plus'
  if (line.startsWith('-')) return 'minus'
}

function Lines({ text, diff }) {
  const [limit, show] = React.useState(1200)
  const lines = React.useMemo(() => text.replace(/\n$/, '').split('\n'), [text])
  if (!text) return <Notice>暂无文本内容</Notice>
  return <>
    <pre className="wb-inspect-code">
      {lines.slice(0, limit).map((line, n) => <span key={n} data-line={diff ? diffClass(line) : undefined}>
        {!diff && <i aria-hidden="true">{n + 1}</i>}
        <code>{line || ' '}</code>
      </span>)}
    </pre>
    {lines.length > limit && <button className="wb-inspect-more" onClick={() => show(limit + 1200)}>继续显示下一页</button>}
  </>
}

function Reader({ path, diff, back }) {
  const { data, error } = useInspection(diff ? 'diff' : 'read', path)
  const [wrap, setWrap] = React.useState(false)
  const [large, expand] = React.useState(false)
  const modal = React.useRef(null)
  React.useEffect(() => {
    if (large) modal.current?.showModal()
  }, [large])
  const content = <>
    <div className="wb-inspect-reader-bar">
      {!large && <Tool name="返回列表" icon={ArrowLeft} onClick={back} />}
      <span title={path}>{path}</span>
      <Tool name="自动换行" icon={WrapText} onClick={() => setWrap(!wrap)} aria-pressed={wrap} />
      {large ? <Tool name="收起预览" icon={X} onClick={() => expand(false)} />
        : <Tool name="放大预览" icon={Maximize2} onClick={() => expand(true)} />}
    </div>
    <div key={path} className="wb-inspect-document" tabIndex={0} data-wrap={wrap}>
      {!data ? <Notice error={error} /> : diff ? data.sections.map(({ title, text }) =>
        <React.Fragment key={title}><h4>{title}</h4><Lines text={text} diff /></React.Fragment>
      ) : <Lines text={data.text} />}
    </div>
  </>
  return large
    ? <dialog ref={modal} className="wb-inspect-preview" aria-label={path} onCancel={() => expand(false)}
        onKeyDown={e => e.stopPropagation()}>{content}</dialog>
    : <div className="wb-inspect-reader">{content}</div>
}

const InspectorContent = React.memo(function InspectorContent({ projectName, mode, path, select }) {
  return <>
    <div className="wb-inspect-browser" hidden={!!path}>
      {mode === 'git'
        ? <Changes select={select} />
        : <FolderRow name={projectName} select={select} />}
    </div>
    {path && <Reader key={path} path={path} diff={mode === 'git'} back={() => select('')} />}
  </>
})

function Panel({ rpc, project, mode, onMode, refreshKey }) {
  const [path, select] = React.useState('')
  const [revision, reload] = React.useState(0)
  const request = React.useRef(rpc)
  request.current = rpc
  const projectId = project?.id
  const source = React.useMemo(() => ({ request, projectId, revision, refreshKey }), [projectId, revision, refreshKey])
  return <section className="wb-inspect-root" aria-label="项目检查器">
    <div className="wb-inspect-tabs">
      {[['files', '文件', Files], ['git', '变更', GitCompareArrows]].map(([key, label, Icon]) => (
        <button key={key} aria-pressed={mode === key} onClick={() => { select(''); onMode(key) }}>
          <Icon size={14} />{label}
        </button>
      ))}
      <Tool name="刷新检查器" icon={RefreshCw} onClick={() => reload(n => n + 1)} disabled={!projectId} />
    </div>
    {!projectId ? <Notice>选择项目后可查看文件和 Git 变更</Notice> :
      <Source.Provider value={source}>
        <InspectorContent projectName={project.name} mode={mode} path={path} select={select} />
      </Source.Provider>}
  </section>
}

export function Inspector(props) {
  // Never show a preview or apply a late reply from the previous project.
  return <Panel key={props.project?.id + '/' + props.mode} {...props} />
}
