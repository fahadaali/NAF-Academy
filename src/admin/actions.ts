'use server'
/* إجراءات اللوحة — كل إجراء: جلسة ← تحقق ← كتابة ← سجل ← إعادة توليد الصفحات العامة. */
import { randomUUID } from 'node:crypto'
import { syncCourseLessons } from '@/server/stream-videos'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { and, count, eq, gt, isNotNull, isNull } from 'drizzle-orm'
import { imageSize } from 'image-size'
import { z } from 'zod'
import { db, schema as s } from '@/server/db'
import { courseScope, requirePermission } from '@/server/auth'
import type { Perm } from '@/lib/permissions'
import { TRASH_OWNER } from './trash-perms'
import { audit } from '@/server/audit'
import { sanitizeSvg } from '@/server/svg'
import { LOGO_SLOTS, mergeBrand, type BrandSettings, type LogoSlotKey } from '@/lib/brand'
import { deleteObject, putObject } from '@/server/storage'
import type { HomeContent } from '@/content/home-defaults'
import type { PagesContent } from '@/content/pages-defaults'
import type { CourseStatus } from '@/content/types'
import { COURSE_STATUS } from '@/lib/enums'
import { chunksOf, inList } from '@/server/db/limits'
import { blocksText } from '@/lib/blocks'
import { zoomMeetingId } from '@/lib/zoom'
import { fileOf } from '@/lib/upload-wire'
import {
  courseInput, errorsOf, homeInput, instructorInput, pagesInput, trackInput,
  type CourseInput, type InstructorInput, type Result, type TrackInput,
} from './schemas'

const now = () => new Date().toISOString()
const idInput = z.string().min(1).max(64)
const token = () => randomUUID().replace(/-/g, '')
const refresh = () => revalidatePath('/', 'layout')

function uniqueError(e: unknown): Result | null {
  const m = String((e as Error)?.message ?? e) + String((e as { cause?: unknown })?.cause ?? '')
  return /UNIQUE/i.test(m) ? { ok: false, errors: { slug: 'هذا الرابط مستخدم من قبل — ربما لعنصر في سلة المحذوفات' } } : null
}

/* ───────── الدورات ───────── */

export async function saveCourse(id: string | null, raw: CourseInput, opts: { confirmDrop?: boolean } = {}): Promise<Result> {
  const admin = await requirePermission('content.write')
  const p = courseInput.safeParse(raw)
  if (!p.success) return { ok: false, errors: errorsOf(p.error), message: 'راجع الحقول المعلّمة' }
  /* المدرب: يحرّر دوراته وحدها، والدورة الجديدة تُربط به فتبقى في دوراته */
  const scope = await courseScope(admin)
  if (scope !== null) {
    if (id && !scope.includes(id)) return { ok: false, errors: {}, message: 'الدورة خارج دوراتك' }
    if (!admin.instructorId) return { ok: false, errors: {}, message: 'حسابك غير مربوط بملف مدرب — اطلب ربطه من «الفريق»' }
    if (!p.data.instructorIds.includes(admin.instructorId)) p.data.instructorIds.push(admin.instructorId)
  }
  const { instructorIds, curriculum, tiers, groupRules, ...rest } = p.data
  /* الوصف النصي يُشتق من الكتل — للبحث والرسائل والنسخ النصية */
  const v = rest.content ? { ...rest, description: blocksText(rest.content) } : rest
  const cid = id ?? randomUUID()
  /* درس أو باقة أُزيلت من المحرّر ولها سجلات متدربين أو طلبات: لا تُحذف بصمت (الحذف يمحو التقدّم والواجبات والحضور) —
     يُطلب تأكيد صريح أولاً */
  if (id && !opts.confirmDrop) {
    const warn = await dropRisks(id, curriculum, tiers)
    if (warn) return { ok: false, errors: {}, message: warn, confirm: warn }
  }
  try {
    if (id) {
      const [before] = await db.select({ slug: s.courses.slug }).from(s.courses).where(eq(s.courses.id, id))
      /* دورة في المحذوفات لا تُحرَّر من محرّر مفتوح قديم — تُسترجع أولاً */
      const done = await db.update(s.courses).set({ ...v, updatedAt: now() }).where(and(eq(s.courses.id, id), isNull(s.courses.deletedAt))).returning({ id: s.courses.id })
      if (!done.length) return { ok: false, errors: {}, message: 'الدورة في المحذوفات — استرجعها أولاً' }
      /* تغيّر الرابط: القديم يبقى محوِّلاً إلى الدورة (301)، والجديد لم يعد تحويلاً لغيرها */
      if (before && before.slug !== v.slug) {
        await db.insert(s.courseSlugs).values({ slug: before.slug, courseId: id }).onConflictDoUpdate({ target: s.courseSlugs.slug, set: { courseId: id } })
        await db.delete(s.courseSlugs).where(eq(s.courseSlugs.slug, v.slug))
      }
    } else {
      await db.insert(s.courses).values({ ...v, id: cid, previewToken: token() })
      await db.delete(s.courseSlugs).where(eq(s.courseSlugs.slug, v.slug))
    }
  } catch (e) {
    return uniqueError(e) ?? { ok: false, errors: {}, message: 'تعذّر الحفظ' }
  }

  /* المدربون يُستبدلون بالترتيب الجديد. والمنهج يُحدَّث بالمعرّفات — لا يُحذف ويُعاد إنشاؤه —
     كي يبقى تقدّم المتدربين وملاحظاتهم واختباراتهم مرتبطة بدروسها. يُحذف فقط ما أُزيل فعلاً. */
  await db.delete(s.courseInstructors).where(eq(s.courseInstructors.courseId, cid))
  for (const part of chunksOf(s.courseInstructors, instructorIds.map((iid, i) => ({ courseId: cid, instructorId: iid, sortOrder: i }))))
    await db.insert(s.courseInstructors).values(part)
  const oldMods = await db.select({ id: s.modules.id }).from(s.modules).where(eq(s.modules.courseId, cid))
  const oldModIds = new Set(oldMods.map((m) => m.id))
  const oldLessons = oldMods.length ? await db.select({ id: s.lessons.id, recording: s.lessons.recording }).from(s.lessons).where(inList(s.lessons.moduleId, [...oldModIds])) : []
  const hadRec = new Set(oldLessons.filter((l) => l.recording && l.recording.provider !== 'none').map((l) => l.id))
  const newRec: string[] = []
  const oldLessonIds = new Set(oldLessons.map((l) => l.id))
  const keepMods = new Set<string>()
  const keepLessons = new Set<string>()
  for (const [mi, m] of curriculum.entries()) {
    const mid = m.id && oldModIds.has(m.id) ? m.id : randomUUID()
    if (oldModIds.has(mid)) await db.update(s.modules).set({ title: m.title, sortOrder: mi }).where(eq(s.modules.id, mid))
    else await db.insert(s.modules).values({ id: mid, courseId: cid, title: m.title, sortOrder: mi })
    keepMods.add(mid)
    for (const [li, l] of m.lessons.entries()) {
      const { id: lid0, ...fields } = l
      const row = { ...fields, moduleId: mid, sortOrder: li, zoomMeetingId: zoomMeetingId(fields.joinUrl) }
      if (lid0 && oldLessonIds.has(lid0)) { await db.update(s.lessons).set(row).where(eq(s.lessons.id, lid0)); keepLessons.add(lid0); if (row.recording && row.recording.provider !== 'none' && !hadRec.has(lid0)) newRec.push(lid0) }
      else { const lid = randomUUID(); await db.insert(s.lessons).values({ ...row, id: lid }); keepLessons.add(lid) }
    }
  }
  const dropLessons = [...oldLessonIds].filter((x) => !keepLessons.has(x))
  if (dropLessons.length) await db.delete(s.lessons).where(inList(s.lessons.id, dropLessons))
  /* نسخة حالة Stream على الدروس تتبع مصدر الفيديو المحفوظ */
  await syncCourseLessons(cid).catch((e) => console.error('stream sync', (e as Error).message))
  const dropMods = [...oldModIds].filter((x) => !keepMods.has(x))
  if (dropMods.length) await db.delete(s.modules).where(inList(s.modules.id, dropMods))
  /* الباقات تُحدَّث بمعرّفاتها حتى لا تنقطع صلتها بالطلبات السابقة */
  const oldTiers = await db.select({ id: s.priceTiers.id }).from(s.priceTiers).where(eq(s.priceTiers.courseId, cid))
  const keep = new Set<string>()
  for (const [i, t] of tiers.entries()) {
    const known = t.id && oldTiers.some((o) => o.id === t.id)
    const row = { name: t.name, description: t.description, price: t.price, compareAt: t.compareAt, features: t.features, highlight: t.highlight, capacity: t.capacity, sortOrder: i }
    if (known) { await db.update(s.priceTiers).set(row).where(eq(s.priceTiers.id, t.id!)); keep.add(t.id!) }
    else { const tid = randomUUID(); await db.insert(s.priceTiers).values({ ...row, id: tid, courseId: cid }); keep.add(tid) }
  }
  const drop = oldTiers.filter((o) => !keep.has(o.id)).map((o) => o.id)
  if (drop.length) await db.delete(s.priceTiers).where(inList(s.priceTiers.id, drop))
  await db.delete(s.groupRules).where(eq(s.groupRules.courseId, cid))
  for (const part of chunksOf(s.groupRules, groupRules.map((g) => ({ id: randomUUID(), courseId: cid, ...g })))) await db.insert(s.groupRules).values(part)
  await audit(admin.name, id ? 'update' : 'create', 'course', cid, v.title, p.data)
  /* تسجيل أُضيف يدوياً لجلسة: يُبلَّغ مسجّلوها */
  if (newRec.length) {
    const { onRecordingReady } = await import('@/server/notify/engine')
    for (const lid of newRec) await onRecordingReady(lid, null)
  }
  /* الإصدار التلقائي: المعلّقة في الدورة تُصدر بعد الردّ (تغيير الإعداد يسري على من استوفى قبله) */
  if (v.certificate?.enabled && v.certificate.autoApprove) {
    after(async () => {
      const { releasePending } = await import('@/server/certificates')
      const n = await releasePending(cid).catch((e) => { console.error('release pending', e); return 0 })
      if (n) { await audit(admin.name, 'release', 'course', cid, `${n} شهادة صدرت بالإصدار التلقائي`); revalidatePath('/learn', 'layout'); revalidatePath('/admin/certificates', 'layout') }
    })
  }
  refresh()
  return { ok: true, id: cid }
}

export async function setCourseStatus(id: string, status: CourseStatus) {
  const admin = await requirePermission('content.write')
  /* SQLite لا يفرض القيم المعدودة — يُتحقق هنا قبل الكتابة */
  if (!z.enum(COURSE_STATUS).safeParse(status).success || !idInput.safeParse(id).success) return
  if (!(await inMyCourses(admin, 'course', id))) return
  const [before] = await db.select({ status: s.courses.status }).from(s.courses).where(eq(s.courses.id, id))
  await db.update(s.courses).set({ status, updatedAt: now() }).where(eq(s.courses.id, id))
  await audit(admin.name, 'status', 'course', id, status, { before: before?.status, status })
  refresh()
}

/** نسخة لدفعة جديدة: مسودة، بلا مقاعد محجوزة ولا مواعيد ولا روابط اجتماعات ولا تسجيلات، بالمنهج والمدربين */
export async function duplicateCourse(id: string): Promise<Result> {
  const admin = await requirePermission('content.write')
  if (!idInput.safeParse(id).success) return { ok: false, errors: {}, message: 'غير موجودة' }
  if (!(await inMyCourses(admin, 'course', id))) return { ok: false, errors: {}, message: 'الدورة خارج دوراتك' }
  const [c] = await db.select().from(s.courses).where(and(eq(s.courses.id, id), isNull(s.courses.deletedAt)))
  if (!c) return { ok: false, errors: {}, message: 'غير موجودة' }
  const nid = randomUUID()
  const suffix = Date.now().toString(36).slice(-4)
  await db.insert(s.courses).values({
    ...c, id: nid, slug: `${c.slug}-${suffix}`.slice(0, 80), title: `${c.title} (نسخة)`, status: 'draft',
    startsAt: null, endsAt: null, publishAt: null, seatsTaken: 0, previewToken: token(), createdAt: now(), updatedAt: now(), deletedAt: null,
  })
  const links = await db.select().from(s.courseInstructors).where(eq(s.courseInstructors.courseId, id))
  for (const part of chunksOf(s.courseInstructors, links.map((l) => ({ ...l, courseId: nid })))) await db.insert(s.courseInstructors).values(part)
  const mods = await db.select().from(s.modules).where(eq(s.modules.courseId, id))
  for (const m of mods) {
    const mid = randomUUID()
    await db.insert(s.modules).values({ ...m, id: mid, courseId: nid })
    const ls = await db.select().from(s.lessons).where(eq(s.lessons.moduleId, m.id))
    /* الجلسة في النسخة اجتماع جديد: لا موعد ولا رابط ولا رقم Zoom (وإلا تنافست النسختان على التسجيل) ولا تسجيل الدفعة السابقة */
    const fresh = ls.map((l) => ({ ...l, id: randomUUID(), moduleId: mid, ...(l.type === 'live' || l.type === 'onsite'
      ? { startsAt: null, endsAt: null, joinUrl: '', zoomMeetingId: null, recording: { provider: 'none' as const } } : {}) }))
    for (const part of chunksOf(s.lessons, fresh)) await db.insert(s.lessons).values(part)
  }
  const tiers = await db.select().from(s.priceTiers).where(eq(s.priceTiers.courseId, id))
  for (const part of chunksOf(s.priceTiers, tiers.map((t) => ({ ...t, id: randomUUID(), courseId: nid })))) await db.insert(s.priceTiers).values(part)
  const rules = await db.select().from(s.groupRules).where(eq(s.groupRules.courseId, id))
  for (const part of chunksOf(s.groupRules, rules.map((r) => ({ ...r, id: randomUUID(), courseId: nid })))) await db.insert(s.groupRules).values(part)
  /* «أبلغني بالدفعة القادمة»: النسخة هي الدفعة القادمة — يُنقل إليها من لم يُبلَّغ بعد، فيصله «فُتح التسجيل» عند فتحها */
  const moved = await db.update(s.interest).set({ courseId: nid, updatedAt: now() })
    .where(and(eq(s.interest.courseId, id), eq(s.interest.kind, 'next_cohort'), isNull(s.interest.notifiedAt))).returning({ id: s.interest.id })
  await audit(admin.name, 'duplicate', 'course', nid, `نسخة من ${c.title}${moved.length ? ` · نُقل ${moved.length} من قائمة «الدفعة القادمة»` : ''}`, { from: id, moved: moved.length })
  refresh()
  return { ok: true, id: nid }
}

export async function reorder(entity: 'course' | 'track' | 'instructor', ids: string[]) {
  const admin = await requirePermission('content.write')
  if (!z.enum(['course', 'track', 'instructor']).safeParse(entity).success || !z.array(idInput).max(500).safeParse(ids).success) return
  /* الترتيب العام للموقع كله — ليس للمدرب المحصور في دوراته */
  if ((await courseScope(admin)) !== null) return
  const table = entity === 'course' ? s.courses : entity === 'track' ? s.tracks : s.instructors
  for (const [i, id] of ids.entries()) await db.update(table).set({ sortOrder: i }).where(eq(table.id, id))
  await audit(admin.name, 'reorder', entity, '-', `${ids.length} عناصر`)
  refresh()
}

/* ───────── المسارات والمدربون ───────── */

export async function saveTrack(id: string | null, raw: TrackInput): Promise<Result> {
  const admin = await requirePermission('content.write')
  if (id !== null && !idInput.safeParse(id).success) return { ok: false, errors: {}, message: 'المسار غير موجود' }
  const p = trackInput.safeParse(raw)
  if (!p.success) return { ok: false, errors: errorsOf(p.error), message: 'راجع الحقول المعلّمة' }
  const tid = id ?? randomUUID()
  try {
    if (id) await db.update(s.tracks).set({ ...p.data, updatedAt: now() }).where(eq(s.tracks.id, id))
    else await db.insert(s.tracks).values({ ...p.data, id: tid, sortOrder: 999 })
  } catch (e) {
    return uniqueError(e) ?? { ok: false, errors: {}, message: 'تعذّر الحفظ' }
  }
  await audit(admin.name, id ? 'update' : 'create', 'track', tid, p.data.title, p.data)
  refresh()
  return { ok: true, id: tid }
}

export async function saveInstructor(id: string | null, raw: InstructorInput): Promise<Result> {
  const admin = await requirePermission('content.write')
  if (id !== null && !idInput.safeParse(id).success) return { ok: false, errors: {}, message: 'المدرب غير موجود' }
  const p = instructorInput.safeParse(raw)
  if (!p.success) return { ok: false, errors: errorsOf(p.error), message: 'راجع الحقول المعلّمة' }
  const iid = id ?? randomUUID()
  try {
    if (id) await db.update(s.instructors).set({ ...p.data, updatedAt: now() }).where(eq(s.instructors.id, id))
    else await db.insert(s.instructors).values({ ...p.data, id: iid, sortOrder: 999 })
  } catch (e) {
    return uniqueError(e) ?? { ok: false, errors: {}, message: 'تعذّر الحفظ' }
  }
  await audit(admin.name, id ? 'update' : 'create', 'instructor', iid, p.data.name, p.data)
  refresh()
  return { ok: true, id: iid }
}

/* ───────── الحذف الناعم والاسترجاع ───────── */

const tables = {
  course: s.courses, track: s.tracks, instructor: s.instructors, media: s.media, coupon: s.coupons,
  organization: s.organizations, template: s.certificateTemplates, cohort: s.cohorts, promotion: s.promotions, contract: s.orgContracts,
} as const
export type Entity = keyof typeof tables
const OWNER: Record<Entity, Perm> = TRASH_OWNER
const isEntity = (e: unknown): e is Entity => typeof e === 'string' && Object.hasOwn(tables, e)

/** المدرب محصور في دوراته: الدورة نفسها أو دفعة من دفعاتها */
async function inMyCourses(admin: Awaited<ReturnType<typeof requirePermission>>, entity: Entity, id: string) {
  const scope = await courseScope(admin)
  if (scope === null) return true
  if (entity === 'course') return scope.includes(id)
  if (entity === 'cohort') {
    const [k] = await db.select({ c: s.cohorts.courseId }).from(s.cohorts).where(eq(s.cohorts.id, id))
    return !!k && scope.includes(k.c)
  }
  return true
}

export async function trash(entity: Entity, id: string): Promise<{ ok: boolean; error?: string }> {
  if (!isEntity(entity)) return { ok: false, error: 'عنصر غير صالح' }
  const admin = await requirePermission(OWNER[entity])
  if (!idInput.safeParse(id).success) return { ok: false, error: 'عنصر غير صالح' }
  if (!(await inMyCourses(admin, entity, id))) return { ok: false, error: 'خارج دوراتك' }
  const t = tables[entity]
  /* دفعة فيها متدربون أو مقاعد مؤسسات غير مخصّصة أو طلبات معلّقة لا تُحذف — يُنقلون أو تُحسم أولاً */
  if (entity === 'cohort') {
    const [n] = await db.select({ n: count() }).from(s.enrollments).where(and(eq(s.enrollments.cohortId, id), eq(s.enrollments.status, 'active')))
    if (n.n) return { ok: false, error: `في الدفعة ${n.n} متدرب — انقلهم إلى دفعة أخرى من صفحة المسجّلين أولاً` }
    const [g] = await db.select({ n: count() }).from(s.seatGrants).where(and(eq(s.seatGrants.cohortId, id), isNull(s.seatGrants.enrollmentId)))
    if (g.n) return { ok: false, error: `للدفعة ${g.n} مقعد مؤسسة لم يُخصَّص بعد — خصّصها أو انقلها أولاً` }
    const [o] = await db.select({ n: count() }).from(s.orderItems).innerJoin(s.orders, eq(s.orders.id, s.orderItems.orderId))
      .where(and(eq(s.orderItems.cohortId, id), eq(s.orders.status, 'pending'), gt(s.orders.expiresAt, now())))
    if (o.n) return { ok: false, error: 'على الدفعة طلب معلّق لم يُدفع بعد — انتظر انتهاء مهلته أو ألغه' }
  }
  /* عقد عليه مقاعد سارية: تُحرَّر أولاً (وإلا بقي وصول أصحابها بلا عقد ظاهر) */
  if (entity === 'contract') {
    const [n] = await db.select({ n: count() }).from(s.enrollments).where(and(eq(s.enrollments.contractId, id), eq(s.enrollments.status, 'active')))
    if (n.n) return { ok: false, error: `على العقد ${n.n} مقعد مخصّص — حرّرها أولاً أو ألغِ العقد` }
  }
  const [before] = await db.select().from(t).where(eq(t.id, id))
  if (!before) return { ok: false, error: 'العنصر غير موجود' }
  await db.update(t).set({ deletedAt: now() }).where(eq(t.id, id))
  await audit(admin.name, 'trash', entity, id, 'نُقل إلى المحذوفات', before)
  /* دعوات الدفعة المفتوحة: رابطها لا يُقبل بلا دفعتها، وتبقى حاجزة مقعداً في الدورة — تُلغى (ولا يعيدها الاسترجاع؛ يُعاد إرسال الدعوة) */
  if (entity === 'cohort') {
    const revoked = await db.update(s.invitations).set({ revokedAt: now(), updatedAt: now() })
      .where(and(eq(s.invitations.cohortId, id), isNull(s.invitations.acceptedAt), isNull(s.invitations.revokedAt))).returning({ id: s.invitations.id })
    if (revoked.length) await audit(admin.name, 'revoke', 'cohort', id, `أُلغيت ${revoked.length} دعوة مفتوحة مع حذف الدفعة`)
  }
  refresh()
  return { ok: true }
}

export async function restore(entity: Entity, id: string): Promise<{ ok: boolean; error?: string }> {
  if (!isEntity(entity)) return { ok: false, error: 'عنصر غير صالح' }
  const admin = await requirePermission(OWNER[entity])
  if (!idInput.safeParse(id).success) return { ok: false, error: 'عنصر غير صالح' }
  if (!(await inMyCourses(admin, entity, id))) return { ok: false, error: 'خارج دوراتك' }
  const t = tables[entity]
  await db.update(t).set({ deletedAt: null }).where(eq(t.id, id))
  await audit(admin.name, 'restore', entity, id, 'استُرجع من المحذوفات')
  refresh()
  return { ok: true }
}

/** حذف نهائي — من صفحة المحذوفات فقط وبعد تأكيد صريح. يفكّ الارتباطات أولاً،
    ويرفض حذف دورة لها طلبات أو تسجيلات (تُؤرشف بدلاً من ذلك) حفاظاً على السجل المالي. */
export async function purge(entity: Entity, id: string, confirm: string): Promise<{ ok: boolean; error?: string }> {
  const admin = await requirePermission('trash.purge')
  if (!isEntity(entity) || !idInput.safeParse(id).success) return { ok: false, error: 'عنصر غير صالح' }
  /* والحذف النهائي يحتاج صلاحية قسم العنصر نفسها (كالاسترجاع)، وفي دورات المدرب وحدها */
  await requirePermission(OWNER[entity])
  if (!(await inMyCourses(admin, entity, id))) return { ok: false, error: 'خارج دوراتك' }
  if (confirm !== 'حذف') return { ok: false, error: 'لم يُؤكَّد الحذف' }
  const t = tables[entity]
  const [row] = await db.select().from(t).where(and(eq(t.id, id), isNotNull(t.deletedAt)))
  if (!row) return { ok: false, error: 'العنصر غير موجود في المحذوفات' }
  if (entity === 'course') {
    const [sold] = await db.select({ n: count() }).from(s.orderItems).where(eq(s.orderItems.courseId, id))
    const [enr] = await db.select({ n: count() }).from(s.enrollments).where(eq(s.enrollments.courseId, id))
    if (sold.n || enr.n) return { ok: false, error: 'للدورة طلبات أو تسجيلات — استرجعها وأرشفها بدلاً من حذفها نهائياً' }
    const mods = await db.select({ id: s.modules.id }).from(s.modules).where(eq(s.modules.courseId, id))
    if (mods.length) await db.delete(s.lessons).where(inList(s.lessons.moduleId, mods.map((m) => m.id)))
    await db.delete(s.modules).where(eq(s.modules.courseId, id))
    await db.delete(s.priceTiers).where(eq(s.priceTiers.courseId, id))
    await db.delete(s.groupRules).where(eq(s.groupRules.courseId, id))
    await db.delete(s.interest).where(eq(s.interest.courseId, id))
    await db.delete(s.courseInstructors).where(eq(s.courseInstructors.courseId, id))
    await db.delete(s.cohorts).where(eq(s.cohorts.courseId, id))
  }
  if (entity === 'cohort') {
    const [sold] = await db.select({ n: count() }).from(s.orderItems).where(eq(s.orderItems.cohortId, id))
    const [enr] = await db.select({ n: count() }).from(s.enrollments).where(eq(s.enrollments.cohortId, id))
    if (sold.n || enr.n) return { ok: false, error: 'للدفعة طلبات أو تسجيلات — تبقى في السجل ولا تُحذف نهائياً' }
    await db.delete(s.cohortSessions).where(eq(s.cohortSessions.cohortId, id))
  }
  if (entity === 'coupon') {
    const [used] = await db.select({ n: count() }).from(s.couponRedemptions).where(eq(s.couponRedemptions.couponId, id))
    if (used.n) return { ok: false, error: 'استُخدم هذا الكوبون في طلبات — يبقى في السجل موقوفاً ولا يُحذف نهائياً' }
  }
  if (entity === 'template') {
    const [def] = await db.select({ d: s.certificateTemplates.isDefault }).from(s.certificateTemplates).where(eq(s.certificateTemplates.id, id))
    if (def?.d) return { ok: false, error: 'القالب الافتراضي لا يُحذف — اجعل غيره افتراضياً أولاً' }
    /* الدورات التي تشير إليه تعود للقالب الافتراضي؛ والشهادات الصادرة لقطات لا تتأثر */
    const refs = await db.select({ id: s.courses.id, c: s.courses.certificate }).from(s.courses)
    for (const r of refs) if (r.c?.templateId === id) await db.update(s.courses).set({ certificate: { ...r.c, templateId: null } }).where(eq(s.courses.id, r.id))
  }
  if (entity === 'track') await db.update(s.courses).set({ trackId: null }).where(eq(s.courses.trackId, id))
  if (entity === 'instructor') await db.delete(s.courseInstructors).where(eq(s.courseInstructors.instructorId, id))
  if (entity === 'media') {
    /* صورة في الهوية أو في قالب شهادة لا تُحذف نهائياً — وإلا اختفى الشعار بصمت وتعذّر حفظ الهوية */
    const used = await mediaInUse(id)
    if (used.length) return { ok: false, error: `الصورة مستعملة في: ${used.join('، ')} — غيّرها هناك أولاً` }
    await db.update(s.courses).set({ coverId: null }).where(eq(s.courses.coverId, id))
    await db.update(s.tracks).set({ coverId: null }).where(eq(s.tracks.coverId, id))
    await db.update(s.instructors).set({ photoId: null }).where(eq(s.instructors.photoId, id))
    await db.update(s.instructors).set({ sceneId: null }).where(eq(s.instructors.sceneId, id))
    const m = row as typeof s.media.$inferSelect
    await deleteObject(m.key)
    /* وتوأمه JPEG لصور المشاركة إن وُجد */
    if (m.ogKey) await deleteObject(m.ogKey)
  }
  await db.delete(t).where(eq(t.id, id))
  await audit(admin.name, 'purge', entity, id, 'حذف نهائي', row)
  refresh()
  return { ok: true }
}

/* ───────── الوسائط ───────── */

const MIME: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg' }
const MAX = 8 * 1024 * 1024

export async function uploadMedia(form: FormData): Promise<{ ok: boolean; id?: string; error?: string }> {
  const admin = await requirePermission('content.write')
  const file = fileOf(form)
  if (!(file instanceof File)) return { ok: false, error: 'لم يُرفق ملف' }
  const ext = MIME[file.type]
  if (!ext) return { ok: false, error: 'الصيغ المقبولة: JPG وPNG وWebP وAVIF وSVG (للشعارات)' }
  if (file.size > MAX) return { ok: false, error: 'الحد الأقصى 8 ميغابايت' }
  let bytes = new Uint8Array(await file.arrayBuffer())
  let width = 0, height = 0
  if (file.type === 'image/svg+xml') {
    /* يُخزَّن الملف المنقّى لا الأصل: عناصر الرسم وخصائصها فقط — الهندسة والألوان كما هي */
    const clean = sanitizeSvg(new TextDecoder().decode(bytes))
    if (!clean) return { ok: false, error: 'ملف SVG غير صالح أو يتضمن عناصر غير مسموحة (نصوص برمجية، روابط، أنماط، صور مضمّنة)' }
    bytes = new TextEncoder().encode(clean.svg)
    width = Math.round(clean.w)
    height = Math.round(clean.h)
  } else try {
    const d = imageSize(bytes)
    width = d.width ?? 0
    height = d.height ?? 0
  } catch {
    return { ok: false, error: 'الملف ليس صورة صالحة' }
  }
  const id = randomUUID()
  const key = `${id.slice(0, 8)}${Date.now().toString(36)}.${ext}`
  await putObject(key, bytes, file.type)
  const alt = String(form.get('alt') ?? '').slice(0, 200) || file.name.replace(/\.[^.]+$/, '').slice(0, 200)
  /* توأم JPEG لصور المشاركة (WebP/AVIF لا تقرؤها) — يُقبل JPEG صالحاً فقط */
  let ogKey: string | null = null
  const og = fileOf(form, 'og')
  if ((file.type === 'image/webp' || file.type === 'image/avif') && og instanceof File && og.type === 'image/jpeg' && og.size <= MAX) {
    const b = new Uint8Array(await og.arrayBuffer())
    if (b[0] === 0xff && b[1] === 0xd8) { ogKey = `${id.slice(0, 8)}${Date.now().toString(36)}-og.jpg`; await putObject(ogKey, b, 'image/jpeg') }
  }
  await db.insert(s.media).values({ id, key, mime: file.type, width, height, size: bytes.length, alt, ogKey })
  await audit(admin.name, 'upload', 'media', id, alt)
  revalidatePath('/admin/media')
  return { ok: true, id }
}

export async function updateMedia(id: string, v: { alt: string; focalX: number; focalY: number }) {
  const admin = await requirePermission('content.write')
  if (!idInput.safeParse(id).success || !z.object({ alt: z.string().max(400), focalX: z.number(), focalY: z.number() }).safeParse(v).success) return
  const clamp = (n: number) => Math.max(0, Math.min(100, Number.isFinite(n) ? n : 50))
  await db.update(s.media).set({ alt: v.alt.slice(0, 200), focalX: clamp(v.focalX), focalY: clamp(v.focalY), updatedAt: now() }).where(eq(s.media.id, id))
  await audit(admin.name, 'update', 'media', id, v.alt, { alt: v.alt.slice(0, 200), focalX: clamp(v.focalX), focalY: clamp(v.focalY) })
  refresh()
}

export async function listMedia() {
  await requirePermission('content.read')
  return db.select().from(s.media).where(isNull(s.media.deletedAt))
}

/* ───────── الرئيسية ───────── */

export async function saveHome(value: HomeContent): Promise<{ ok: boolean; message?: string }> {
  const admin = await requirePermission('site.write')
  const p = homeInput.safeParse(value)
  if (!p.success) return { ok: false, message: Object.values(errorsOf(p.error))[0] ?? 'محتوى غير صالح' }
  const clean = p.data as HomeContent
  await db.insert(s.settings).values({ key: 'home', value: clean }).onConflictDoUpdate({ target: s.settings.key, set: { value: clean, updatedAt: now() } })
  await audit(admin.name, 'update', 'home', 'home', 'الصفحة الرئيسية', clean)
  refresh()
  return { ok: true }
}

export async function savePages(value: PagesContent): Promise<{ ok: boolean; message?: string }> {
  const admin = await requirePermission('site.write')
  const p = pagesInput.safeParse(value)
  if (!p.success) return { ok: false, message: Object.values(errorsOf(p.error))[0] ?? 'محتوى غير صالح' }
  const clean = p.data as PagesContent
  await db.insert(s.settings).values({ key: 'pages', value: clean }).onConflictDoUpdate({ target: s.settings.key, set: { value: clean, updatedAt: now() } })
  await audit(admin.name, 'update', 'pages', 'pages', 'الصفحات العامة', clean)
  refresh()
  return { ok: true }
}

/** أين تُستعمل الصورة مما لا يحتمل غيابها: الهوية (الشعارات والأيقونة) وقوالب الشهادات */
async function mediaInUse(id: string): Promise<string[]> {
  const out: string[] = []
  const [brand] = await db.select().from(s.settings).where(eq(s.settings.key, 'brand'))
  const b = mergeBrand(brand?.value as Partial<BrandSettings> | null)
  const names: Record<LogoSlotKey, string> = { academy: 'شعار الأكاديمية (صيغة الشريط)', lockup: 'الشعار الكامل', mark: 'رمز الأكاديمية' }
  for (const k of LOGO_SLOTS) if (Object.values(b[k]).includes(id)) out.push(names[k])
  if (b.icon === id) out.push('أيقونة التطبيق')
  const [home] = await db.select().from(s.settings).where(eq(s.settings.key, 'home'))
  if (JSON.stringify(home?.value ?? {}).includes(`"${id}"`)) out.push('الصفحة الرئيسية (الآراء أو الشركاء)')
  const tpls = await db.select({ name: s.certificateTemplates.name, design: s.certificateTemplates.design }).from(s.certificateTemplates)
  for (const t of tpls) if (JSON.stringify(t.design ?? {}).includes(`"${id}"`)) out.push(`قالب الشهادة «${t.name}»`)
  return out
}

/** ما سيضيع إن حُفظ المنهج والباقات كما هي: دروس أُزيلت ولها سجلات متدربين، وباقات أُزيلت عليها طلبات */
async function dropRisks(courseId: string, curriculum: CourseInput['curriculum'], tiers: CourseInput['tiers']): Promise<string | null> {
  const keepL = new Set(curriculum.flatMap((m) => m.lessons.map((l) => l.id).filter(Boolean) as string[]))
  const old = await db.select({ id: s.lessons.id, title: s.lessons.title }).from(s.lessons).innerJoin(s.modules, eq(s.modules.id, s.lessons.moduleId)).where(eq(s.modules.courseId, courseId))
  const gone = old.filter((l) => !keepL.has(l.id))
  const lines: string[] = []
  if (gone.length) {
    const ids = gone.map((g) => g.id)
    const tables = [s.lessonProgress, s.attendance, s.quizAttempts, s.submissions, s.questions, s.notes] as const
    const touched = new Map<string, Set<string>>()
    for (const t of tables) {
      const rows = await db.select({ lessonId: t.lessonId, learnerId: t.learnerId }).from(t).where(inList(t.lessonId, ids))
      for (const r of rows) (touched.get(r.lessonId) ?? touched.set(r.lessonId, new Set()).get(r.lessonId)!).add(r.learnerId)
    }
    for (const g of gone) if (touched.get(g.id)?.size) lines.push(`«${g.title}» (${touched.get(g.id)!.size} متدرب)`)
  }
  const keepT = new Set(tiers.map((t) => t.id).filter(Boolean) as string[])
  const oldT = await db.select({ id: s.priceTiers.id, name: s.priceTiers.name }).from(s.priceTiers).where(eq(s.priceTiers.courseId, courseId))
  for (const t of oldT.filter((x) => !keepT.has(x.id))) {
    const [o] = await db.select({ n: count() }).from(s.orderItems).where(eq(s.orderItems.tierId, t.id))
    if (o.n) lines.push(`باقة «${t.name}» (${o.n} طلب)`)
  }
  return lines.length ? `ستُحذف نهائياً مع سجلاتها: ${lines.join('، ')}. أبقها، أو أكّد الحذف.` : null
}
