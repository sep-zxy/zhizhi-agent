import { MeadowSelect } from '../../MeadowSelect.tsx'

export function PageJump({ current, total, jump }: {
  readonly current: number
  readonly total: number
  readonly jump: (page: number) => void
}) {
  if (total <= 80) return <label className="page-jump">跳至
    <MeadowSelect aria-label="跳转到页码" value={current} onChange={event => jump(Number(event.target.value))}>
      {Array.from({ length: total }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} / {total}</option>)}
    </MeadowSelect>
  </label>
  return <form className="page-jump" onSubmit={(event) => {
    event.preventDefault()
    jump(Number(new FormData(event.currentTarget).get('page')))
  }}>
    <input key={current} type="number" aria-label="输入页码" name="page" inputMode="numeric" min={1} max={total} required defaultValue={current}/>
    / {total}<button type="submit" className="btn compact">跳转</button>
  </form>
}
