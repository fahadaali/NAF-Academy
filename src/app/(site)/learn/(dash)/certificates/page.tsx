import { desc, eq, inArray } from 'drizzle-orm'
import { brandView } from '@/server/brand'
import { db, schema as s } from '@/server/db'
import { currentLearner } from '@/server/learner-auth'
import { certImages, hasNationalId, verifyUrl, viewData } from '@/server/certificates'
import { CertificateView } from '@/components/CertificateView'
import { DEFAULT_DESIGN, linkedinUrl, mergeRules, pendingNote } from '@/lib/certificate'
import { CopyLink } from '@/site/CopyLink'
import st from '@/site/learn/learn.module.css'

const LABEL: Record<string, string> = { rejected: 'لم تُعتمد', revoked: 'أُلغيت' }

export default async function MyCertificates() {
  const me = (await currentLearner())!
  const rows = await db.select().from(s.certificates).where(eq(s.certificates.learnerId, me.id)).orderBy(desc(s.certificates.updatedAt))
  if (!rows.length)
    return <div className={st.empty}><strong>لا شهادات بعد.</strong><span>تصدر الشهادة بعد استيفاء متطلبات الدورة — تابع تقدّمك من صفحة كل دورة.</span><a className="btn" href="/learn">دوراتي</a></div>
  const brand = await brandView()
  /* رقم الهوية شرط للإصدار: الشهادة المستوفاة تنتظره قبل الاعتماد */
  const needsId = !hasNationalId(me.nationalId)
  /* دورات المعلّقة وإصدارها: التلقائي لا يُقال عنه «بانتظار الاعتماد» (قائمة صغيرة: شهادات متدرب واحد) */
  const pendingCourses = [...new Set(rows.filter((c) => c.status === 'pending').map((c) => c.courseId))]
  const auto = new Set(pendingCourses.length
    ? (await db.select({ id: s.courses.id, rules: s.courses.certificate }).from(s.courses).where(inArray(s.courses.id, pendingCourses))).filter((c) => mergeRules(c.rules).autoApprove).map((c) => c.id)
    : [])
  const views = await Promise.all(rows.map(async (c) => ({ c, v: c.status === 'issued' ? await viewData(c) : null, img: c.status === 'issued' ? await certImages(c.design ?? DEFAULT_DESIGN) : {} })))
  return (
    <div className={st.grid}>
      {views.map(({ c, v, img }) => (
        <article key={c.id} className={st.course}>
          {v && <a href={`/certificates/${c.code}`} aria-label={`صفحة شهادة ${c.courseTitle}`}><CertificateView design={c.design ?? DEFAULT_DESIGN} data={v} brand={brand} images={img} /></a>}
          <h2>{c.courseTitle}</h2>
          {c.status === 'issued' ? (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <a className="btn" href={`/certificates/${c.code}/pdf?download`}>تنزيل PDF</a>
              <a className="btn ghost" href={linkedinUrl({ course: c.courseTitle, code: c.code!, url: verifyUrl(c.code!), issuedAt: c.issuedAt! })} target="_blank" rel="noopener noreferrer">أضف إلى LinkedIn</a>
              <CopyLink url={verifyUrl(c.code!)} label="نسخ رابط التحقق" />
            </div>
          ) : (
            <>
              <p className={st.next}>{c.status === 'pending' ? pendingNote(auto.has(c.courseId), !needsId) : LABEL[c.status]}{c.reason ? ` — ${c.reason}` : ''}</p>
              {c.status === 'pending' && needsId && <a className="btn" href="/learn/profile?next=/learn/certificates">أضف رقم هويتك لإصدار الشهادة</a>}
            </>
          )}
        </article>
      ))}
    </div>
  )
}
