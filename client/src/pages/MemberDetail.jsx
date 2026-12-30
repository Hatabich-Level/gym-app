import React, { useState } from 'react'
import {
  TODAY, fmtDate, uid, addCalMonths, addDays, daysDiff, abonStatus, getActiveAbon,
  getActiveTrainerAbon, getMemberDebt, STATUS_LABEL, STATUS_TAG, nowTime,
  isTrainerAbonExpired, TRAINER_ABON_EXPIRY_DAYS
} from '../utils'
import { Modal, FRow, MethodToggle, MethodPill, ProgressBar, IconBtn, ChangeCalc } from '../components/UI'
import { VisitCalendar, ReminderModal, TDot } from '../components/Extras'
import { trainerColorById } from '../trainerColors'

export default function MemberDetail({
  memberId, members, abons, payments, role, uname,
  onBack, onSaveMember, onDeleteMember, pushAbons, pushPayment, deletePayment, unlinkCard, loading,
  trainers, assignTrainer
}) {
  const mem = members.find(m => m.id === memberId)
  const [modal, setModal] = useState(null) // 'edit'|'abon'|'pay'|'extend'|'freeze'
  const isOwner = role === 'owner'
  const isAdmin = role === 'owner' || role === 'admin'

  if (!mem) return null

  const allAbons = abons.filter(a => a.memberId === memberId && a.type !== 'trainer' && !a.deleted)
    .sort((a,b) => (b.startDate||'').localeCompare(a.startDate||''))
  const activeAbon = getActiveAbon(memberId, abons)
  // Для відображення в головній картці беремо активний абонемент, а якщо
  // такого немає (наприклад, разовий вже "закрився" одразу після
  // покупки/відвідування) — показуємо останній за датою запис, щоб деталі
  // (ціна, оплата, час відвідування) не зникали з очей одразу.
  const displayAbon = activeAbon || allAbons[0] || null
  const st = displayAbon ? abonStatus(displayAbon) : null
  const trainerAbon = getActiveTrainerAbon(memberId, abons)
  // Для відображення картки — навіть якщо абонемент тренера щойно "згорів"
  // через 30 днів невикористання, або заморожений — покажемо це явно, а не
  // просто мовчки приховаємо картку (щоб було зрозуміло, чому пропали заняття)
  const trainerAbonExpiredUnused = !trainerAbon
    ? abons.find(a => a.memberId === memberId && a.type === 'trainer' && !a.deleted && a.sessionsLeft > 0 && isTrainerAbonExpired(a))
    : null
  const trainerAbonFrozen = (!trainerAbon && !trainerAbonExpiredUnused)
    ? abons.find(a => a.memberId === memberId && a.type === 'trainer' && !a.deleted && a.sessionsLeft > 0 && a.frozen)
    : null
  const trainerAbonDisplay = trainerAbon || trainerAbonExpiredUnused || trainerAbonFrozen
  const debt = activeAbon ? getMemberDebt(memberId, abons, payments) : 0

  // Виявлення забруднених даних: кілька записів з active=true одночасно
  // (могло лишитись зі старих версій). Показуємо найновіший, а решту
  // пропонуємо деактивувати одним натисканням.
  const allActiveRaw = abons.filter(a => a.memberId === memberId && a.active && !a.deleted && a.type !== 'trainer')
  const duplicateActiveAbons = allActiveRaw.filter(a => a.id !== (activeAbon && activeAbon.id))

  // Історія (все, крім запису, що показаний у головній картці)
  const history = allAbons.filter(a => a.id !== (displayAbon && displayAbon.id))

  const memberPays = payments
    .filter(p => p.memberId === memberId && p.kind !== 'session')
    .sort((a,b) => (b.date+(b.time||'')).localeCompare(a.date+(a.time||'')))
    .slice(0, 10)

  async function fixDuplicateAbons() {
    if (!confirm(`Знайдено ${duplicateActiveAbons.length} застарілих "активних" запис(и/ів). Позначити їх неактивними? Поточний абонемент (${fmtDate(activeAbon?.startDate)}) залишиться без змін.`)) return
    await pushAbons(duplicateActiveAbons.map(a => ({ ...a, active: false })))
  }

  async function doFreeze(startDate, until) {
    const updated = { ...activeAbon, frozen: true, freezeStart: startDate, freezeUntil: until || null }
    await pushAbons([updated])
    setModal(null)
  }

  async function doUnfreeze() {
    const frozenDays = daysDiff(activeAbon.freezeStart, TODAY)
    const freezeLog = [...(activeAbon.freezeLog || []), { from: activeAbon.freezeStart, to: TODAY, days: frozenDays }]
    const updated = {
      ...activeAbon,
      frozen: false,
      freezeStart: null,
      freezeUntil: null,
      extraDays: (activeAbon.extraDays || 0) + frozenDays,
      freezeLog,
      // продовжили наперед: новий період ще не почався — зсуваємо і його початок
      ...(activeAbon.cycleStart && activeAbon.cycleStart > activeAbon.freezeStart ? { cycleStart: addDays(activeAbon.cycleStart, frozenDays) } : {}),
      endDate: activeAbon.type === 'month' && activeAbon.endDate ? addDays(activeAbon.endDate, frozenDays) : activeAbon.endDate
    }
    await pushAbons([updated])
  }

  // Стирає саме той абонемент, що зараз показаний у картці (displayAbon) —
  // раніше стирались лише "активні" записи, тож закритий разовий (він уже
  // active:false) не видалявся взагалі і кнопка не мала жодного ефекту.
  async function deleteCurrentAbon() {
    if (!displayAbon) return
    if (!confirm(`Стерти абонемент клієнта ${mem.name} (${fmtDate(displayAbon.startDate)})? Цю дію не можна скасувати.`)) return
    await pushAbons([{ ...displayAbon, active: false, deleted: true }])
  }

  return (
    <div className="fullscreen detail-view" style={{ minHeight: '100vh', background: 'var(--bg)', paddingBottom: 40 }}>
      {/* Header */}
      <div className="mhdr">
        <button className="back" onClick={onBack}>
          <svg width="8" height="14" viewBox="0 0 8 14" fill="none">
            <path d="M7 1L1 7l6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          Назад
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: 16, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}><TDot color={trainerColorById(mem.trainerId)} />{mem.name}</div>
          <div style={{ fontSize: 12, color: 'var(--txt2)' }}>{mem.phone || ''}</div>
        </div>
        {isAdmin && (
          <button className="btn-sm keep-ro" title="Нагадати клієнту" aria-label="Нагадати клієнту" style={{ background: 'var(--s2)', border: '1px solid var(--brd)', color: 'var(--txt)', borderRadius: 8, padding: '6px 10px', marginRight: 6 }} onClick={() => setModal('remind')}>💬</button>
        )}
        {isOwner && (
          <button className="btn-sm btn-gray" style={{ background: 'var(--s2)', border: '1px solid var(--brd)', color: 'var(--txt2)', borderRadius: 8 }} onClick={() => setModal('edit')}>
            ✏️ Редагувати
          </button>
        )}
      </div>

      {mem.discount > 0 && (
        <div style={{ padding: '10px 14px 0' }}>
          <div className="disc-box" style={{ margin: 0 }}>
            <div className="disc-head"><span className="disc-badge">Знижка {mem.discount}%</span>{mem.discountNote && <span className="disc-note">{mem.discountNote}</span>}</div>
            <div className="disc-line">{mem.discount === 100 ? 'Зал безкоштовний (абонемент і разове) — платити не потрібно. На тренера не діє' : 'Зал зі знижкою 50% (абонемент і разове). На тренера не діє'}</div>
          </div>
        </div>
      )}

      {isAdmin && (
        <div style={{ padding: '10px 14px 0' }}>
          <div className="card" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ fontSize: 13, color: mem.cardId ? 'var(--grn)' : 'var(--txt2)' }}>
              🪪 {mem.cardId ? 'NFC-картка прив\'язана' : 'NFC-картка не прив\'язана'}
              {mem.cardId && <span style={{ color: 'var(--txt2)', fontSize: 11, marginLeft: 8 }}>{mem.cardId}</span>}
            </div>
            {mem.cardId && unlinkCard && (
              <button
                className="btn-sm"
                style={{ background: 'rgba(255,51,102,.1)', border: '1px solid rgba(255,51,102,.3)', color: 'var(--red)', borderRadius: 8, padding: '4px 10px', fontSize: 12 }}
                onClick={() => { if (confirm(`Відв'язати картку від ${mem.name}?`)) unlinkCard(memberId) }}
              >Відв'язати</button>
            )}
          </div>
        </div>
      )}

      {isAdmin && assignTrainer && (
        <div style={{ padding: '10px 14px 0' }}>
          <div className="card" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 13, color: 'var(--txt2)', display: 'flex', alignItems: 'center', gap: 8 }}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 016-6h4a6 6 0 016 6v1"/></svg>
              Тренер клієнта
            </div>
            <select
              value={mem.trainerId || ''}
              disabled={loading}
              onChange={e => assignTrainer([memberId], e.target.value || null)}
              style={{ maxWidth: 260, flex: '1 1 180px' }}
            >
              <option value="">— без тренера —</option>
              {(trainers || []).filter(t => t.role === 'trainer' || t.id === mem.trainerId).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </div>
        </div>
      )}

      <div style={{ padding: 14 }} className="detail-grid">
        <div className="detail-col-main">
          {/* Trainer abon (заняття) — показуємо окремо, якщо є */}
          {trainerAbonDisplay && (
            <div className="card">
              <div className="ct">🎫 Абонемент від тренера</div>
              {trainerAbonExpiredUnused ? (
                <div style={{ background: 'rgba(255,51,102,.08)', border: '1px solid rgba(255,51,102,.25)', borderRadius: 'var(--r2)', padding: '10px 12px', marginBottom: 10, fontSize: 13, color: 'var(--red)', lineHeight: 1.5 }}>
                  ⚠️ Прострочено — не використано за {TRAINER_ABON_EXPIRY_DAYS} днів від дати покупки ({fmtDate(trainerAbonDisplay.startDate)}). Залишок занять згорів.
                </div>
              ) : trainerAbonFrozen ? (
                <div style={{ background: 'rgba(91,141,246,.08)', border: '1px solid rgba(91,141,246,.25)', borderRadius: 'var(--r2)', padding: '10px 12px', marginBottom: 10, fontSize: 13, color: 'var(--acc)', lineHeight: 1.5 }}>
                  ❄️ Заморожено тренером — відлік 30 днів призупинено, списати заняття зараз не можна.
                </div>
              ) : (() => {
                const deadline = addDays(trainerAbonDisplay.startDate, TRAINER_ABON_EXPIRY_DAYS + (trainerAbonDisplay.extraDays || 0))
                const daysLeft = daysDiff(TODAY, deadline)
                return daysLeft <= 7 && (
                  <div style={{ background: 'rgba(245,166,35,.08)', border: '1px solid rgba(245,166,35,.25)', borderRadius: 'var(--r2)', padding: '10px 12px', marginBottom: 10, fontSize: 13, color: 'var(--ylw)' }}>
                    ⏳ Згорить через {daysLeft} дн., якщо не використати (до {fmtDate(deadline)})
                  </div>
                )
              })()}
              <div className="irow">
                <span className="ikey">Залишилось занять</span>
                <span className="ival" style={{ color: trainerAbonExpiredUnused ? 'var(--txt2)' : 'var(--grn)', fontWeight: 700 }}>{trainerAbonDisplay.sessionsLeft} з {trainerAbonDisplay.totalSessions}</span>
              </div>
              {trainerAbonDisplay.price > 0 && (
                <div className="irow"><span className="ikey">Ціна</span><span className="ival">{trainerAbonDisplay.price} грн</span></div>
              )}
              <div className="irow"><span className="ikey">Початок</span><span className="ival">{fmtDate(trainerAbonDisplay.startDate)}</span></div>
              {trainerAbonDisplay.bonusLog && trainerAbonDisplay.bonusLog.length > 0 && (
                <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--brd)' }}>
                  {trainerAbonDisplay.bonusLog.map((b, i) => (
                    <div key={i} style={{ fontSize: 12, color: 'var(--txt2)', marginBottom: 4 }}>
                      ➕ {b.date}: +{b.count} зан. — {b.reason}
                    </div>
                  ))}
                </div>
              )}
              {!trainerAbonFrozen && (!trainerAbonExpiredUnused || isAdmin) && (
                <button className="btn-sm btn-acc" style={{ marginTop: 10, width: '100%' }} onClick={() => setModal('addTrainerSessions')}>
                  {trainerAbonExpiredUnused ? '+ Додати заняття і відновити абонемент' : '+ Додати заняття (поважна причина)'}
                </button>
              )}
              {trainerAbonFrozen && isAdmin && (
                <button
                  className="btn-sm"
                  style={{ marginTop: 10, width: '100%', background: 'var(--s2)', border: '1px solid var(--brd)', color: 'var(--txt)' }}
                  onClick={async () => {
                    const frozenDays = daysDiff(trainerAbonFrozen.freezeStart || trainerAbonFrozen.startDate, TODAY)
                    await pushAbons([{ ...trainerAbonFrozen, frozen: false, freezeStart: null, extraDays: (trainerAbonFrozen.extraDays || 0) + frozenDays }])
                  }}
                >▶️ Розморозити</button>
              )}
            </div>
          )}

          {/* Freeze banner */}
          {activeAbon && activeAbon.frozen && (
            <div className="frozen-banner">
              ❄️ Заморожено {daysDiff(activeAbon.freezeStart, TODAY)} дн. тому (з {fmtDate(activeAbon.freezeStart)}). Дні будуть додані до абонементу після розморозки.
              {activeAbon.freezeUntil && <div style={{ marginTop: 6, fontWeight: 600 }}>⏰ Авто-розморозка: {fmtDate(activeAbon.freezeUntil)}</div>}
            </div>
          )}

          {/* Data-integrity warning: duplicate active abons */}
          {duplicateActiveAbons.length > 0 && isAdmin && (
            <div className="card" style={{ borderColor: 'rgba(255,51,102,.35)', background: 'rgba(255,51,102,.06)' }}>
              <div style={{ fontSize: 13, color: 'var(--txt)', marginBottom: 10, lineHeight: 1.5 }}>
                ⚠️ У клієнта знайдено {duplicateActiveAbons.length} застарілих запис(и/ів), позначених як "активні" одночасно з поточним абонементом. Показується найновіший, але радимо це полагодити.
              </div>
              <button className="btn btn-red btn-sm" onClick={fixDuplicateAbons}>🔧 Полагодити дублікати</button>
            </div>
          )}

          {/* Active abon card */}
          {displayAbon ? (
            <ActiveAbonCard
              abon={displayAbon} status={st} role={role} debt={debt}
              onPay={() => setModal('pay')}
              onExtend={() => setModal('extend')}
              onFreeze={() => setModal('freeze')}
              onUnfreeze={doUnfreeze}
              onDeleteAbon={deleteCurrentAbon}
              onTransfer={() => setModal('transfer')}
            />
          ) : (
            isAdmin && (
              <div className="card" style={{ textAlign: 'center', padding: 28 }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>🎫</div>
                <div style={{ fontSize: 15, marginBottom: 16, color: 'var(--txt2)' }}>Немає активного абонементу</div>
                <button className="btn btn-acc" onClick={() => setModal('abon')}>+ Додати абонемент</button>
              </div>
            )
          )}

          {isAdmin && displayAbon && (
            <button className="btn btn-gray" style={{ marginBottom: 12 }} onClick={() => setModal('abon')}>
              + Новий абонемент
            </button>
          )}
        </div>

        <div className="detail-col-side">
          <VisitCalendar memberId={memberId} abons={abons} />

          {/* Visit history */}
          {displayAbon && (displayAbon.visits || []).length > 0 && (
            <div className="card">
              <div className="ct">Відвідування</div>
              {[...displayAbon.visits].reverse().slice(0, 15).map((v, i) => (
                <div key={i} className="vitem">
                  <span>{fmtDate(v.date)}</span>
                  <span style={{ color: 'var(--txt2)' }}>{v.time}</span>
                </div>
              ))}
            </div>
          )}

          {/* Payments tied to abon (history) */}
          {memberPays.length > 0 && (
            <div className="card">
              <div className="ct">Платежі</div>
              {memberPays.map(p => (
                <div key={p.id} className="payment-item">
                  <div>
                    <div>{fmtDate(p.date)}{p.time ? ' ' + p.time : ''}</div>
                    <div style={{ color: 'var(--txt2)', fontSize: 11 }}>{p.note || 'Абонемент'}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <MethodPill method={p.method} />
                    <span style={{ color: 'var(--grn)', fontWeight: 600 }}>+{p.amount} грн</span>
                    {isAdmin && (
                      <IconBtn onClick={() => { if (confirm('Видалити платіж?')) deletePayment(p.id) }} title="Видалити">✕</IconBtn>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Abon history */}
          {history.length > 0 && (
            <div className="card">
              <div className="ct">Історія абонементів</div>
              {history.map(ab => <AbonRow key={ab.id} abon={ab} />)}
            </div>
          )}
        </div>
      </div>

      <div className="danger-zone" style={{ padding: '0 14px' }}>
        {/* Danger zone */}
        {isOwner && (
          <button className="btn btn-red" onClick={() => {
            if (confirm(`Видалити клієнта ${mem.name}?\n\nВсі абонементи будуть видалені.`)) {
              onDeleteMember(memberId)
              onBack()
            }
          }}>🗑 Видалити клієнта</button>
        )}
      </div>

      {/* Modals */}
      {modal === 'edit' && (
        <EditMemberModal
          member={mem}
          onSave={data => { onSaveMember(memberId, data); setModal(null) }}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'abon' && (
        <AddAbonModal
          memberId={memberId}
          activeAbon={activeAbon}
          memberName={mem.name}
          discount={mem.discount || 0}
          discountNote={mem.discountNote || ''}
          by={role + (uname ? ':' + uname : '')}
          onSave={async (ab, payment) => {
            // Разове не чіпає місячний абонемент (напр. заморожений)
            const staleActive = ab.type === 'visit' ? [] : abons.filter(a => a.id !== ab.id && a.memberId === memberId && a.active && !a.deleted && a.type !== 'trainer')
            if (staleActive.length) await pushAbons([...staleActive.map(a => ({ ...a, active: false })), ab])
            else await pushAbons([ab])
            if (payment) await pushPayment(payment)
            setModal(null)
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'pay' && activeAbon && (
        <PayAbonModal
          abon={activeAbon}
          debt={debt}
          memberId={memberId}
          memberName={mem.name}
          onSave={async (p, updatedAbon) => {
            await pushPayment(p)
            if (updatedAbon) await pushAbons([updatedAbon])
            setModal(null)
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'extend' && displayAbon && (
        <ExtendAbonModal
          abon={displayAbon}
          memberId={memberId}
          memberName={mem.name}
          onSave={async (updatedAbon, payment) => {
            await pushAbons([updatedAbon])
            if (payment) await pushPayment(payment)
            setModal(null)
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'remind' && (
        <ReminderModal member={mem} abons={abons} payments={payments} onClose={() => setModal(null)} />
      )}
      {modal === 'freeze' && activeAbon && (
        <FreezeModal
          abon={activeAbon}
          onSave={doFreeze}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'addTrainerSessions' && trainerAbonDisplay && !trainerAbonFrozen && (
        <AddTrainerSessionsModal
          abon={trainerAbonDisplay}
          onSave={async (updatedAbon) => {
            await pushAbons([updatedAbon])
            setModal(null)
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'transfer' && displayAbon && (
        <TransferAbonModal
          abon={displayAbon}
          fromName={mem.name}
          members={members.filter(m => m.id !== memberId)}
          abons={abons}
          onSave={async (targetMember) => {
            const updated = {
              ...displayAbon,
              memberId: targetMember.id,
              memberName: targetMember.name,
              transferLog: [...(displayAbon.transferLog || []), { from: mem.name, to: targetMember.name, date: TODAY }]
            }
            // Якщо в одержувача вже є свій активний абонемент — деактивуємо
            // його (як і при звичайному додаванні нового абонемента), щоб не
            // виникало 2 "активних" записи одночасно і плутанини з боргом
            const targetStaleActive = abons.filter(a =>
              a.memberId === targetMember.id && a.id !== displayAbon.id && a.active && !a.deleted && a.type !== 'trainer'
            )
            const toSave = targetStaleActive.length
              ? [updated, ...targetStaleActive.map(a => ({ ...a, active: false }))]
              : [updated]
            await pushAbons(toSave)
            setModal(null)
            onBack()
          }}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  )
}

// ── Active abon card ──────────────────────────────────────────────────────────
function ActiveAbonCard({ abon, status, role, debt, onPay, onExtend, onFreeze, onUnfreeze, onDeleteAbon, onTransfer }) {
  const isAdmin = role === 'owner' || role === 'admin'
  const st = status
  const tagClass = STATUS_TAG[st] || 'tag-gray'
  const isMonth = abon.type === 'month'
  const isVisit = abon.type === 'visit'

  const visits = abon.visits || []
  const todayVisit = visits.find(v => v.date === TODAY)
  const monthVisits = visits.filter(v => v.date.slice(0,7) === TODAY.slice(0,7))

  const rem = isMonth && abon.endDate ? daysDiff(TODAY, abon.endDate) : null
  const cycleFrom = abon.cycleStart || abon.startDate
  const totalSpan = isMonth && cycleFrom && abon.endDate ? Math.max(1, daysDiff(cycleFrom, abon.endDate)) : null
  const usedSpan = isMonth && cycleFrom ? Math.min(totalSpan || 1, Math.max(0, daysDiff(cycleFrom, TODAY))) : null
  const pct = totalSpan ? Math.round((usedSpan / totalSpan) * 100) : 0

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 15 }}>
          {isMonth ? '📅 Місячний безліміт' : isVisit ? '🎟 Разовий' : 'Абонемент'}
        </div>
        <span className={`ai-tag ${tagClass}`}>{STATUS_LABEL[st] || st}</span>
      </div>

      {isMonth && (
        <>
          <div className="irow"><span className="ikey">{abon.cycleStart && abon.cycleStart !== abon.startDate ? 'Початок періоду' : 'Початок'}</span><span className="ival">{fmtDate(cycleFrom)}</span></div>
          <div className="irow"><span className="ikey">Закінчення</span><span className="ival">{fmtDate(abon.endDate)}</span></div>
          {abon.cycleStart && abon.cycleStart !== abon.startDate && (
            <div className="irow"><span className="ikey">Перший абонемент з</span><span className="ival" style={{ color: 'var(--txt2)' }}>{fmtDate(abon.startDate)}</span></div>
          )}
          {abon.extraDays > 0 && (
            <div className="irow"><span className="ikey">Додано (заморозка)</span><span className="ival" style={{ color: 'var(--ice)' }}>+{abon.extraDays} дн.</span></div>
          )}
          {(st === 'active' || st === 'ending') && rem !== null && (
            <>
              <div className="irow">
                <span className="ikey">Залишилось</span>
                <span className="ival" style={{ color: rem <= 3 ? 'var(--ylw)' : 'var(--grn)' }}>{rem} дн.</span>
              </div>
              <ProgressBar value={usedSpan} max={totalSpan} color={rem <= 3 ? 'var(--ylw)' : 'var(--acc)'} />
            </>
          )}
          <div className="irow" style={{ paddingTop: 10 }}>
            <span className="ikey">Відвідувань цього місяця</span>
            <span className="ival">{monthVisits.length}</span>
          </div>
        </>
      )}

      {abon.price > 0 && (
        <div className="irow">
          <span className="ikey">Вартість</span>
          <span className="ival">{abon.price} грн</span>
        </div>
      )}
      {debt > 0 ? (
        <div className="irow">
          <span className="ikey">Борг</span>
          <span className="ival" style={{ color: 'var(--ylw)' }}>{debt} грн</span>
        </div>
      ) : abon.price > 0 && (
        <div className="irow">
          <span className="ikey">Статус оплати</span>
          <span className="ival" style={{ color: 'var(--grn)' }}>✅ Оплачено повністю</span>
        </div>
      )}

      {todayVisit && (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--grn)' }}>✅ Відмічено сьогодні о {todayVisit.time}</div>
      )}

      {isAdmin && (
        <div className="grid2" style={{ marginTop: 10, marginBottom: 0 }}>
          {debt > 0 && (
            <button className="btn btn-grn btn-sm" onClick={onPay}>💰 Оплата</button>
          )}
          {isMonth && (
            <button className="btn btn-ylw btn-sm" onClick={onExtend}>🔄 Продовжити</button>
          )}
          {!abon.frozen && st !== 'expired' && (
            <button className="btn btn-ice btn-sm" onClick={onFreeze}>❄️ Заморозити</button>
          )}
          {abon.frozen && (
            <button className="btn btn-acc btn-sm" onClick={onUnfreeze}>▶️ Розморозити</button>
          )}
          <button className="btn btn-gray btn-sm" onClick={onTransfer}>👤 Передати іншому</button>
          <button className="btn btn-red btn-sm" onClick={onDeleteAbon}>🗑️ Стерти абон.</button>
        </div>
      )}
    </div>
  )
}

function AbonRow({ abon }) {
  const st = abonStatus(abon)
  return (
    <div className="irow">
      <div>
        <div style={{ fontSize: 13, fontWeight: 500 }}>
          {abon.type === 'month' ? '📅 ' : '🎟 '}
          {fmtDate(abon.cycleStart || abon.startDate)}{abon.endDate ? ' → ' + fmtDate(abon.endDate) : ''}
        </div>
      </div>
      <span className={`ai-tag ${STATUS_TAG[st] || 'tag-gray'}`}>{STATUS_LABEL[st] || '—'}</span>
    </div>
  )
}

// ── Edit member ───────────────────────────────────────────────────────────────
function EditMemberModal({ member, onSave, onClose }) {
  const [name, setName] = useState(member.name || '')
  const [phone, setPhone] = useState(member.phone || '')
  const [isTrainer, setIsTrainer] = useState(!!member.isTrainer)
  const [discount, setDiscount] = useState(member.discount || 0)
  const [discountNote, setDiscountNote] = useState(member.discountNote || '')
  return (
    <Modal title="Редагувати клієнта" onClose={onClose}>
      <FRow label="ПІБ"><input type="text" value={name} onChange={e => setName(e.target.value)} /></FRow>
      <FRow label="Телефон"><input type="text" value={phone} onChange={e => setPhone(e.target.value)} /></FRow>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: 'var(--txt2)', marginBottom: 14, cursor: 'pointer' }}>
        <input type="checkbox" checked={isTrainer} onChange={e => setIsTrainer(e.target.checked)} style={{ width: 17, height: 17 }} />
        👔 Це тренер
      </label>
      <FRow label="Знижка на зал (абонемент і разове, не на тренера)">
        <div className="method-toggle">
          {[[0, 'Немає'], [50, '50%'], [100, '100%']].map(([v, l]) => (
            <button key={v} className={`method-btn ${discount === v ? (v === 0 ? 'on-card' : 'on-cash') : ''}`} onClick={() => setDiscount(v)}>{l}</button>
          ))}
        </div>
      </FRow>
      {discount > 0 && (
        <FRow label="Примітка до знижки">
          <input type="text" value={discountNote} onChange={e => setDiscountNote(e.target.value)} placeholder="напр.: тренер залу, платить 550" />
        </FRow>
      )}
      <button className="btn btn-grn" onClick={() => { if (!name.trim()) return alert('Введіть ПІБ'); onSave({ name: name.trim(), phone: phone.trim(), isTrainer, discount, discountNote: discount > 0 ? discountNote.trim() : '' }) }}>
        💾 Зберегти
      </button>
    </Modal>
  )
}

// ── Add new abon ──────────────────────────────────────────────────────────────
function AddAbonModal({ memberId, memberName, activeAbon, by, discount = 0, discountNote = '', onSave, onClose }) {
  const [type, setType] = useState('month')
  const [dur, setDur] = useState(1)
  const [price, setPrice] = useState('')
  const [paid, setPaid] = useState('')
  const [startDate, setStartDate] = useState(TODAY)
  const [method, setMethod] = useState('cash')
  const [toCash, setToCash] = useState(true)
  const [cashDate, setCashDate] = useState('today')
  // id сталі, поки вікно відкрите: повтор після обриву зв'язку оновить той самий запис, а не створить другу оплату
  const [ids] = useState(() => ({ abon: uid(), pay: uid() }))
  const [saving, setSaving] = useState(false)

  const endDate = type === 'month' ? addCalMonths(startDate || TODAY, dur) : null

  const fullPrice = parseFloat(price) || 0
  const finalPrice = discount > 0 ? Math.round(fullPrice * (100 - discount) / 100) : fullPrice

  async function save() {
    if (saving) return
    const p = finalPrice
    const pa = discount === 100 ? 0 : (parseFloat(paid) || 0)
    const abonId = ids.abon
    const ab = {
      id: abonId, memberId,
      type, startDate: startDate || TODAY,
      endDate, price: p, paid: pa,
      ...(discount > 0 ? { fullPrice, discount, discountNote } : {}),
      // Разовий вважається одразу використаним (клієнт прийшов і оплатив
      // "тут і зараз"), тож він одразу закривається — не лишається "активним"
      active: type === 'visit' ? false : true,
      frozen: false, freezeStart: null,
      extraDays: 0, freezeLog: [],
      visits: type === 'visit' ? [{ date: startDate || TODAY, time: nowTime(), by }] : [],
      ...(activeAbon ? { prevAbonId: activeAbon.id } : {})
    }
    let payment = null
    if (pa > 0 && toCash) {
      payment = {
        id: ids.pay, kind: 'abon', memberId, memberName,
        abonId,
        date: cashDate === 'today' ? TODAY : startDate,
        time: nowTime(), amount: pa, method
      }
    }
    setSaving(true)
    try { await onSave(ab, payment) } catch (e) { alert('Не збережено: ' + e.message + '. Натисніть ще раз.') } finally { setSaving(false) }
  }

  return (
    <Modal title="Новий абонемент" onClose={onClose}>
      <FRow label="Тип">
        <div className="method-toggle">
          {[['month','📅 Місячний'],['visit','🎟 Разовий']].map(([v,l]) => (
            <button key={v} className={`method-btn ${type===v?'on-card':''}`} onClick={() => setType(v)}>{l}</button>
          ))}
        </div>
      </FRow>
      {type === 'month' && (
        <FRow label="Тривалість (міс)">
          <select value={dur} onChange={e => setDur(+e.target.value)}>
            {[1,2,3,6,12].map(n => <option key={n} value={n}>{n} міс</option>)}
          </select>
        </FRow>
      )}
      <FRow label="Дата початку">
        <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} />
      </FRow>
      {type === 'month' && endDate && (
        <div style={{ fontSize: 12, color: 'var(--txt2)', marginBottom: 14 }}>
          Кінець: <b style={{ color: 'var(--txt)' }}>{fmtDate(endDate)}</b>
        </div>
      )}
      <FRow label={discount > 0 ? 'Повна вартість (грн)' : 'Вартість (грн)'}><input type="number" value={price} onChange={e => setPrice(e.target.value)} placeholder="0" /></FRow>
      {discount > 0 && (
        <div className="disc-box">
          <div className="disc-head"><span className="disc-badge">Знижка {discount}%</span>{discountNote && <span className="disc-note">{discountNote}</span>}</div>
          {discount === 100
            ? <div className="disc-line">Безкоштовно — платити не потрібно, боргу не буде</div>
            : <div className="disc-line">До сплати: <b>{finalPrice} грн</b> <span style={{ color: 'var(--txt2)' }}>(замість {fullPrice} грн)</span></div>}
        </div>
      )}
      {discount < 100 && <FRow label="Оплачено (грн)"><input type="number" value={paid} onChange={e => setPaid(e.target.value)} placeholder={discount > 0 ? String(finalPrice) : '0'} /></FRow>}
      {discount < 100 && parseFloat(paid) > 0 && (
        <>
          <FRow label="Записати в касу">
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14 }}>
              <input type="checkbox" checked={toCash} onChange={e => setToCash(e.target.checked)} />
              Так, записати платіж
            </label>
          </FRow>
          {toCash && (
            <>
              <MethodToggle value={method} onChange={setMethod} />
              {method === 'cash' && <ChangeCalc due={parseFloat(paid) || 0} />}
              <FRow label="Дата платежу">
                <div className="method-toggle">
                  <button className={`method-btn ${cashDate==='today'?'on-cash':''}`} onClick={() => setCashDate('today')}>Сьогодні</button>
                  <button className={`method-btn ${cashDate==='start'?'on-cash':''}`} onClick={() => setCashDate('start')}>Дата початку</button>
                </div>
              </FRow>
            </>
          )}
        </>
      )}
      <button className="btn btn-grn" onClick={save}>💾 Зберегти абонемент</button>
    </Modal>
  )
}

// ── Pay (purchase) abon debt ──────────────────────────────────────────────────
function PayAbonModal({ abon, debt, memberId, memberName, onSave, onClose }) {
  const [amount, setAmount] = useState(String(debt || ''))
  const [method, setMethod] = useState('cash')
  const [note, setNote] = useState('')
  const [payId] = useState(uid)
  const [saving, setSaving] = useState(false)

  async function save() {
    if (saving) return
    const a = parseFloat(amount) || 0
    if (!a) { alert('Вкажіть суму'); return }
    const p = {
      id: payId, kind: 'abon', memberId, memberName,
      date: TODAY, time: nowTime(), amount: a, method, note,
      abonId: abon.id
    }
    const updated = { ...abon, paid: (abon.paid||0) + a }
    setSaving(true)
    try { await onSave(p, updated) } catch (e) { alert('Не збережено: ' + e.message + '. Натисніть ще раз.') } finally { setSaving(false) }
  }

  return (
    <Modal title="Оплата абонементу" onClose={onClose}>
      <FRow label="Сума (грн)"><input type="number" value={amount} onChange={e => setAmount(e.target.value)} /></FRow>
      <MethodToggle value={method} onChange={setMethod} />
      {method === 'cash' && <ChangeCalc due={parseFloat(amount) || 0} />}
      <FRow label="Примітка"><input type="text" value={note} onChange={e => setNote(e.target.value)} placeholder="необов'язково" /></FRow>
      <button className="btn btn-grn" onClick={save}>💰 Записати оплату</button>
    </Modal>
  )
}

// ── Extend abon ───────────────────────────────────────────────────────────────
function ExtendAbonModal({ abon, memberId, memberName, onSave, onClose }) {
  const [dur, setDur] = useState(1)
  const [price, setPrice] = useState('')
  const [method, setMethod] = useState('cash')

  const [saving, setSaving] = useState(false)

  // Запам'ятовуємо дату й id при відкритті: повтор після обриву не додасть другий місяць чи оплату
  const [curEnd] = useState(() => abon.endDate && abon.endDate >= TODAY ? abon.endDate : TODAY)
  const [payId] = useState(uid)
  const newEnd = abon.type === 'month' ? addCalMonths(curEnd, dur) : null

  async function save() {
    if (saving) return // повторне натискання не має створювати другу оплату
    const p = parseFloat(price) || 0
    const updated = abon.type === 'month'
      ? { ...abon, endDate: newEnd, active: true, cycleStart: curEnd }
      : abon
    let payment = null
    if (p > 0) {
      payment = { id: payId, kind: 'abon', memberId, memberName, abonId: abon.id, date: TODAY, time: nowTime(), amount: p, method, extension: true, note: `продовження ${dur} міс.` }
    }
    setSaving(true)
    try { await onSave(updated, payment) } catch (e) { alert('Не збережено: ' + e.message + '. Натисніть ще раз.') } finally { setSaving(false) }
  }

  return (
    <Modal title="Продовжити абонемент" onClose={onClose}>
      {abon.type === 'month' && (
        <>
          <FRow label="Поточний абонемент до">
            <div style={{ fontSize: 16, fontWeight: 600 }}>{fmtDate(curEnd)}</div>
          </FRow>
          <FRow label="Продовжити на (міс)">
            <select value={dur} onChange={e => setDur(+e.target.value)}>
              {[1,2,3].map(n => <option key={n} value={n}>{n} міс</option>)}
            </select>
          </FRow>
          <div style={{ fontSize: 13, color: 'var(--grn)', marginBottom: 14 }}>
            📅 Новий період: <b>{fmtDate(curEnd)}</b> — <b>{fmtDate(newEnd)}</b>{price ? ' · ' + price + ' грн' : ''}
          </div>
        </>
      )}
      <FRow label="Сума (грн)"><input type="number" value={price} onChange={e => setPrice(e.target.value)} placeholder="500" /></FRow>
      <FRow label="Спосіб оплати"><MethodToggle value={method} onChange={setMethod} /></FRow>
      {method === 'cash' && <ChangeCalc due={parseFloat(price) || 0} />}
      <button className="btn btn-grn" disabled={saving} onClick={save}>{saving ? 'Зберігаю…' : '🔄 Продовжити'}</button>
    </Modal>
  )
}

// ── Freeze ────────────────────────────────────────────────────────────────────
function FreezeModal({ abon, onSave, onClose }) {
  const [startDate, setStartDate] = useState(TODAY)
  const [until, setUntil] = useState('')
  const min = abon.startDate || undefined

  function save() {
    if (!startDate) { alert('Вкажіть дату початку заморозки'); return }
    if (startDate > TODAY) { alert('Дата не може бути в майбутньому'); return }
    if (until && until <= TODAY) { alert('Дата повернення має бути після сьогодні'); return }
    onSave(startDate, until || null)
  }

  return (
    <Modal title="❄️ Заморозити абонемент" onClose={onClose}>
      <div className="card">
        <div style={{ fontSize: 14, color: 'var(--txt2)', marginBottom: 14, lineHeight: 1.6 }}>
          Кінець заморозки визначиться після розморозки. Всі дні додадуться до абонементу автоматично.
        </div>
        <FRow label="Початок заморозки">
          <input type="date" value={startDate} max={TODAY} min={min} onChange={e => setStartDate(e.target.value)} />
        </FRow>
        <FRow label="Повернення (необовʼязково — розморозиться автоматично)">
          <input type="date" value={until} min={addDays(TODAY, 1)} onChange={e => setUntil(e.target.value)} />
        </FRow>
        <button className="btn btn-ice" onClick={save}>❄️ Заморозити</button>
      </div>
    </Modal>
  )
}

// ── Add trainer sessions (поважна причина) ────────────────────────────────────
export function AddTrainerSessionsModal({ abon, onSave, onClose }) {
  const [count, setCount] = useState(1)
  const [reason, setReason] = useState('')
  const expired = isTrainerAbonExpired(abon)

  function save() {
    const n = parseInt(count) || 0
    if (n <= 0) { alert('Вкажіть кількість занять (більше 0)'); return }
    if (!reason.trim()) { alert('Вкажіть причину'); return }
    const bonusLog = [...(abon.bonusLog || []), { date: TODAY, count: n, reason: reason.trim() + (expired ? ' (абонемент відновлено)' : '') }]
    const updated = {
      ...abon,
      sessionsLeft: abon.sessionsLeft + n,
      totalSessions: abon.totalSessions + n,
      // прострочений абонемент оживає: ще 30 днів від сьогодні
      ...(expired ? { extraDays: daysDiff(abon.startDate, TODAY) } : {}),
      bonusLog
    }
    onSave(updated)
  }

  return (
    <Modal title="➕ Додати заняття тренера" onClose={onClose}>
      <div className="card">
        <div style={{ fontSize: 14, color: 'var(--txt2)', marginBottom: 14, lineHeight: 1.6 }}>
          Зараз залишилось <b>{abon.sessionsLeft}</b> з <b>{abon.totalSessions}</b> занять. Додай додаткові заняття клієнту за поважної причини (компенсація, вибачення тощо) — без оплати.
          {expired && <div style={{ marginTop: 8, color: 'var(--ylw)' }}>Абонемент прострочений — після додавання він знову стане дійсним ще на {TRAINER_ABON_EXPIRY_DAYS} днів від сьогодні.</div>}
        </div>
        <FRow label="Кількість занять">
          <input type="number" value={count} onChange={e => setCount(e.target.value)} min={1} />
        </FRow>
        <FRow label="Причина">
          <input type="text" value={reason} onChange={e => setReason(e.target.value)} placeholder="напр: тренер запізнився / хвороба тренера" />
        </FRow>
        <button className="btn btn-acc" onClick={save}>💾 Додати заняття</button>
      </div>
    </Modal>
  )
}

// ── Transfer abon to another member ────────────────────────────────────────────
function TransferAbonModal({ abon, fromName, members, abons, onSave, onClose }) {
  const [search, setSearch] = useState('')
  const [targetId, setTargetId] = useState(null)
  const [targetName, setTargetName] = useState('')
  const [confirmStep, setConfirmStep] = useState(false)

  const results = searchMembers(members, search, targetId)
  const targetHasOwnActive = targetId
    ? abons.some(a => a.memberId === targetId && a.id !== abon.id && a.active && !a.deleted && a.type !== 'trainer')
    : false

  function pick(m) {
    setTargetId(m.id); setTargetName(m.name); setSearch(m.name)
  }

  function proceed() {
    if (!targetId) { alert('Виберіть клієнта, якому передати абонемент'); return }
    setConfirmStep(true)
  }

  function confirm() {
    onSave({ id: targetId, name: targetName })
  }

  return (
    <Modal title="👤 Передати абонемент іншому клієнту" onClose={onClose}>
      {!confirmStep ? (
        <>
          <div style={{ fontSize: 13, color: 'var(--txt2)', marginBottom: 14, lineHeight: 1.6 }}>
            Абонемент клієнта <b style={{ color: 'var(--txt)' }}>{fromName}</b> (залишок днів/занять, історія відвідувань) повністю перейде іншому клієнту. У <b style={{ color: 'var(--txt)' }}>{fromName}</b> цей абонемент більше не показуватиметься.
          </div>
          <FRow label="Кому передати">
            <input
              type="search" placeholder="Пошук клієнта..."
              value={search}
              onChange={e => { setSearch(e.target.value); if (targetId) { setTargetId(null); setTargetName('') } }}
            />
          </FRow>
          {results.length > 0 && (
            <div style={{ background: 'var(--s1)', borderRadius: 'var(--r)', border: '1px solid var(--brd)', padding: '0 12px', marginBottom: 14 }}>
              {results.map(m => (
                <div key={m.id} className="mi" onClick={() => pick(m)}>
                  <div className="mi-info"><div className="mi-name" style={{ fontSize: 14 }}>{m.name}</div></div>
                  <span style={{ color: 'var(--acc)', fontSize: 12 }}>Вибрати</span>
                </div>
              ))}
            </div>
          )}
          <button className="btn btn-gray" onClick={proceed}>Далі</button>
        </>
      ) : (
        <>
          <div style={{ background: 'rgba(245,166,35,.08)', border: '1px solid rgba(245,166,35,.25)', borderRadius: 'var(--r2)', padding: '12px 14px', marginBottom: 16, fontSize: 14, lineHeight: 1.7 }}>
            ⚠️ Точно передати абонемент від <b>{fromName}</b> до <b style={{ color: 'var(--acc)' }}>{targetName}</b>?<br />
            Цю дію можна скасувати, тільки передавши абонемент назад вручну.
            {targetHasOwnActive && (
              <><br /><br />⚠️ У <b>{targetName}</b> вже є свій активний абонемент — він буде <b>деактивований</b>, щоб не було двох активних одночасно.</>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" style={{ flex: 1, background: 'var(--s1)', border: '1px solid var(--brd)' }} onClick={() => setConfirmStep(false)}>Назад</button>
            <button className="btn btn-grn" style={{ flex: 1 }} onClick={confirm}>✅ Так, передати</button>
          </div>
        </>
      )}
    </Modal>
  )
}

function searchMembers(members, search, targetId) {
  const q = search.toLowerCase().trim()
  if (!q || targetId) return []
  return members.filter(m => m.name.toLowerCase().includes(q)).slice(0, 8)
}