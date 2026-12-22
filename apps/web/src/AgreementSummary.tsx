import { describeCadence, type Delegation } from '@aide/contracts'
import { agreementStatus, patrolSummary } from './agreementStatus.js'
import { openDelegation } from './locate.js'

export function AgreementSummary({ item }: { item: typeof Delegation._output }) {
  const status = agreementStatus(item)
  const patrol = patrolSummary(item)
  return (
    <section className="agreement agreement-summary" aria-label="委托回执">
      <div className="agreement-summary-head">
        <strong className={'status-badge ' + status.tone}>{status.label}</strong>
        <h3>{item.terms.goal}</h3>
      </div>
      <div className="agreement-summary-detail">
        <span aria-label="执行规律">{describeCadence(item.schedule)}</span>
        {patrol && <small aria-label="巡检健康状态">{patrol.text}</small>}
      </div>
      <button type="button" className="quiet btn-sm" onClick={() => openDelegation(item.id)}>
        管理委托
      </button>
    </section>
  )
}
