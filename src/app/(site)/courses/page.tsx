import type { Metadata } from 'next'
import { catalog, pagesContent } from '@/server/queries'
import { Catalog } from '@/site/Catalog'
import { PageHero } from '@/site/PageHero'
import { itemList, ldJson } from '@/lib/seo'
import { siteUrl } from '@/server/site'
import { plain } from '@/motion/kashida'

export const revalidate = 300
export async function generateMetadata(): Promise<Metadata> {
  const { courses: c } = await pagesContent()
  return { title: c.eyebrow || 'الدورات', description: c.seoDescription || undefined, alternates: { canonical: '/courses' } }
}

export default async function Courses() {
  const [{ courses, tracks, instructors }, { courses: head }] = await Promise.all([catalog(), pagesContent()])
  return (
    <>
      {/* قائمة الدورات لقوقل (Course list) — كل عنصر رابط صفحة دورة فيها بيانات Course */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ldJson(itemList(siteUrl() ?? '', plain(head.title) || 'الدورات', courses.map((c) => `/courses/${c.slug}`))) }} />
      <PageHero eyebrow={head.eyebrow} title={head.title} body={head.body || undefined} />
      <div className="wrap"><Catalog courses={courses} tracks={tracks} instructors={instructors} /></div>
    </>
  )
}
