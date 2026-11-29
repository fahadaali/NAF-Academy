import type { MetadataRoute } from 'next'
import { catalog } from '@/server/queries'
import { siteUrl } from '@/server/site'
import { latest } from '@/lib/seo'

export const revalidate = 3600

/* الصفحات العامة وحدها — الدورات الظاهرة للعموم والمسارات المرئية والمدربون الظاهرون.
   الروابط مطلقة دائماً (شرط قوقل): بلا SITE_URL صالح في الإنتاج تُعاد خريطة فارغة بدل روابط نسبية مرفوضة.
   تاريخ التعديل من الدورات نفسها: المسار والمدرب بأحدث دوراتهما، والرئيسية وصفحة الدورات بأحدث الكل. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const site = siteUrl()
  if (!site) return []
  const { courses, tracks, instructors, rows } = await catalog()
  const updated = new Map(rows.map((r) => [r.row.slug, r.row.updatedAt]))
  const abs = (u: string) => (/^https?:\/\//.test(u) ? u : `${site}${u}`)
  const newest = latest(courses.map((c) => updated.get(c.slug)))
  const of = (pick: (c: (typeof courses)[number]) => boolean) => latest(courses.filter(pick).map((c) => updated.get(c.slug)))
  return [
    { url: `${site}/`, lastModified: newest, changeFrequency: 'weekly', priority: 1 },
    { url: `${site}/courses`, lastModified: newest, changeFrequency: 'daily', priority: 0.9 },
    { url: `${site}/tracks`, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${site}/certificates/verify`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${site}/policies`, changeFrequency: 'yearly', priority: 0.2 },
    ...courses.map((c) => ({
      url: `${site}/courses/${c.slug}`, lastModified: updated.get(c.slug), changeFrequency: 'weekly' as const, priority: c.status === 'open' ? 0.9 : 0.6,
      ...(c.cover ? { images: [abs(c.cover.url)] } : {}),
    })),
    ...tracks.map((t) => ({
      url: `${site}/tracks/${t.slug}`, lastModified: of((c) => c.track === t.slug), changeFrequency: 'weekly' as const, priority: 0.7,
      ...(t.cover ? { images: [abs(t.cover.url)] } : {}),
    })),
    ...instructors.filter((p) => p.display !== 'hidden').map((p) => ({
      url: `${site}/instructors/${p.slug}`, lastModified: of((c) => !!c.instructors?.includes(p.slug)), changeFrequency: 'monthly' as const, priority: 0.5,
      ...(p.photo ? { images: [abs(p.photo.url)] } : {}),
    })),
  ]
}
