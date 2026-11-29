import type { MetadataRoute } from 'next'
import { siteUrl } from '@/server/site'

/* المحتوى العام يُفهرس، والخاص لا (حسابي، اللوحة، الطلبات، الملفات، الدفع).
   الدخول وصفحة التسجيل مربوطتان من كل صفحة عامة وعليهما noindex: لا تُحجبان هنا حتى يقرأ قوقل الوسم فيُسقطهما،
   فالمحجوب يبقى في الفهرس رابطاً بلا محتوى («Indexed, though blocked by robots.txt») */
export default function robots(): MetadataRoute.Robots {
  const site = siteUrl()
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/admin', '/api', '/auth', '/learn', '/learn-go', '/files', '/orders', '/invite', '/unsubscribe', '/offline', '/courses/*/preview'] }],
    /* رابط الخريطة مطلق فقط — بلا SITE_URL لا يُذكر بدل رابط غير صالح */
    ...(site ? { sitemap: `${site}/sitemap.xml`, host: site } : {}),
  }
}
