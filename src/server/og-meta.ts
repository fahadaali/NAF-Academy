import 'server-only'
/* بيانات المشاركة لصفحة مفردة: Next يدمج البيانات الوصفية سطحياً، فـopenGraph في صفحة يستبدل ما في الجذر كله —
   فيُعاد هنا اسم الموقع واللغة مع عنوان الصفحة ووصفها ورابطها (صورة opengraph-image تُلحق تلقائياً) */
import type { Metadata } from 'next'
import { brandView } from './brand'

export async function pageOg(p: { title: string; description?: string; url: string; type?: 'website' | 'profile' }): Promise<Metadata['openGraph']> {
  return { locale: 'ar_SA', type: p.type ?? 'website', siteName: (await brandView()).name, title: p.title, description: p.description, url: p.url }
}
