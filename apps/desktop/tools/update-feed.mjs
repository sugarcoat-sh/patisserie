/** PATISSERIE_UPDATE_FEED: electron-updater publish options as JSON, or a URL (a generic feed). stage.mjs bakes it into the app; dist.mjs makes the matching update files */
export function updateFeed(text = process.env.PATISSERIE_UPDATE_FEED?.trim()) {
  if (!text) return null
  if (/^https?:\/\//.test(text)) return { provider: 'generic', url: text }
  const feed = JSON.parse(text)
  if (typeof feed?.provider !== 'string') throw new Error('PATISSERIE_UPDATE_FEED needs a provider')
  return feed
}
