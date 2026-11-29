/* بيانات schema.org: الدورة بنمطها وموعدها وسعرها وتقييمها، ومسار التنقل، ومنع إغلاق الوسم */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { breadcrumbs, course, itemList, latest, ldJson, verifyToken } from '../src/lib/seo'

const base = { slug: 'evidence', title: 'نظام الإثبات', description: 'دورة', mode: 'onsite', hours: 9, startsAt: '2026-12-14T16:00:00+03:00', city: 'الرياض', price: 189000, free: false, available: true, instructors: [{ name: 'د. سارة', slug: 'sara' }] }

test('الدورة الحضورية: CourseInstance بالمكان والعبء والسعر بالريال', () => {
  const c = course('https://a.sa', base) as Record<string, any>
  assert.equal(c['@type'], 'Course')
  assert.equal(c.offers.price, '1890.00')
  assert.equal(c.offers.priceCurrency, 'SAR')
  assert.equal(c.offers.availability, 'https://schema.org/InStock')
  const i = c.hasCourseInstance[0]
  assert.equal(i.courseMode, 'onsite')
  assert.equal(i.courseWorkload, 'PT9H')
  assert.equal(i.location.address.addressLocality, 'الرياض')
  assert.equal(i.instructor[0].url, 'https://a.sa/instructors/sara')
  assert.equal(c.aggregateRating, undefined, 'لا تقييم بلا مراجعات')
})

test('المسجّلة المجانية المكتملة بتقييم', () => {
  const c = course('https://a.sa', { ...base, mode: 'recorded', free: true, available: false, startsAt: null, rating: { avg: 4.6, count: 12 } }) as Record<string, any>
  assert.equal(c.offers.price, '0.00')
  assert.equal(c.offers.category, 'Free')
  assert.equal(c.offers.availability, 'https://schema.org/SoldOut')
  assert.equal(c.hasCourseInstance[0].courseMode, 'online')
  assert.equal(c.hasCourseInstance[0].location, undefined)
  assert.deepEqual(c.aggregateRating, { '@type': 'AggregateRating', ratingValue: 4.6, ratingCount: 12, bestRating: 5, worstRating: 1 })
})

test('مسار التنقل بروابط مطلقة، وJSON-LD لا يغلق الوسم', () => {
  const b = breadcrumbs('https://a.sa', [['الرئيسية', '/'], ['الدورات', '/courses']])
  assert.equal(b.itemListElement[1].item, 'https://a.sa/courses')
  assert.equal(b.itemListElement[1].position, 2)
  assert.doesNotMatch(ldJson({ x: '</script><script>alert(1)</script>' }), /<\/script>/)
})

test('قائمة الدورات: روابط مطلقة بترتيبها وعددها', () => {
  const l = itemList('https://a.sa', 'الدورات', ['/courses/a', '/courses/b']) as Record<string, any>
  assert.equal(l['@type'], 'ItemList')
  assert.equal(l.numberOfItems, 2)
  assert.deepEqual(l.itemListElement[1], { '@type': 'ListItem', position: 2, url: 'https://a.sa/courses/b' })
})

test('رمز التحقق: الرمز وحده أو وسم meta منسوخاً، والمريب يُرفض', () => {
  assert.equal(verifyToken('  abcDEF123_-xyz  '), 'abcDEF123_-xyz')
  assert.equal(verifyToken('<meta name="google-site-verification" content="Zx9_Q-1234567890abc" />'), 'Zx9_Q-1234567890abc')
  assert.equal(verifyToken("<meta name='msvalidate.01' content='0123456789ABCDEF0123456789ABCDEF'>"), '0123456789ABCDEF0123456789ABCDEF')
  assert.equal(verifyToken(''), '')
  assert.equal(verifyToken('"><script>alert(1)</script>'), '')
  assert.equal(verifyToken('short'), '')
})

test('أحدث تاريخ: يتجاوز الفارغ وغير الصالح', () => {
  assert.equal(latest(['2026-01-02T00:00:00Z', null, 'x', '2026-03-01T00:00:00Z', undefined]), '2026-03-01T00:00:00Z')
  assert.equal(latest([null, undefined]), undefined)
})
