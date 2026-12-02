/**
 * How the community orders challenges by "relevance".
 *
 * score = weighted rating + engagement + freshness
 * - weighted rating: the average pulled toward a prior of 3 stars, so one perfect vote does not beat many good ones;
 * - engagement: logarithm of plays, downloads, favorites and comments (the first ones matter the most);
 * - freshness: 1 on the day it is published, 0.5 after a month, fading without ever reaching zero.
 *
 * `relevanceScore` is the reference. `relevanceExpression` is the same formula for a Mongo aggregation,
 * which is what sorts the list; a test keeps both equal.
 */
import { CommunityStats } from '../../models/creatorChallenge'

const DAY_MS = 24 * 60 * 60 * 1000

export const RELEVANCE = {
  priorStars: 3,
  priorWeight: 5,
  engagementWeight: 0.5,
  freshnessWeight: 1.5,
  freshnessDays: 30,
  /** What each kind of activity adds to the engagement. */
  activityWeights: { plays: 1, downloads: 2, favoriteCount: 3, commentCount: 2 }
} as const

export const relevanceScore = (stats: CommunityStats | undefined, publishedAt: Date, now = new Date()): number => {
  const { priorStars, priorWeight, engagementWeight, freshnessWeight, freshnessDays, activityWeights } = RELEVANCE
  const value = (field: keyof CommunityStats) => stats?.[field] || 0

  const votes = value('ratingCount')
  const rating = (value('ratingAvg') * votes + priorStars * priorWeight) / (votes + priorWeight)
  const activity = value('plays') * activityWeights.plays + value('downloads') * activityWeights.downloads +
    value('favoriteCount') * activityWeights.favoriteCount + value('commentCount') * activityWeights.commentCount
  const ageDays = Math.max(0, (now.getTime() - new Date(publishedAt).getTime()) / DAY_MS)

  return rating + engagementWeight * Math.log(1 + activity) + freshnessWeight / (1 + ageDays / freshnessDays)
}

const field = (name: keyof CommunityStats) => ({ $ifNull: [`$community.${name}`, 0] })

export const relevanceExpression = (now = new Date()) => {
  const { priorStars, priorWeight, engagementWeight, freshnessWeight, freshnessDays, activityWeights } = RELEVANCE
  return {
    $add: [
      { $divide: [
        { $add: [{ $multiply: [field('ratingAvg'), field('ratingCount')] }, priorStars * priorWeight] },
        { $add: [field('ratingCount'), priorWeight] }
      ] },
      { $multiply: [engagementWeight, { $ln: { $add: [
        1,
        { $multiply: [field('plays'), activityWeights.plays] },
        { $multiply: [field('downloads'), activityWeights.downloads] },
        { $multiply: [field('favoriteCount'), activityWeights.favoriteCount] },
        { $multiply: [field('commentCount'), activityWeights.commentCount] }
      ] } }] },
      { $divide: [freshnessWeight, { $add: [1, { $divide: [
        { $max: [0, { $subtract: [now, '$publication.publishedAt'] }] },
        freshnessDays * DAY_MS
      ] }] }] }
    ]
  }
}
