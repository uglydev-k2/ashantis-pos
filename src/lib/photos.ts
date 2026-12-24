/** Small versions of the shop's own product photos, resized by the shop's website. */
const SITE = "https://ashantiskitchenware.com";
const HOSTED = /^https:\/\/(ashantiskitchenware\.com\/|pub-42edf90558254b8d9aa11f560e681afc\.r2\.dev\/)/;

export function photoThumb(url: string, width: 256 | 384 | 640 = 384): string {
  if (!HOSTED.test(url)) return url;
  const src = url.startsWith(`${SITE}/`) ? url.slice(SITE.length) : url;
  return `${SITE}/_next/image?url=${encodeURIComponent(src)}&w=${width}&q=75`;
}
