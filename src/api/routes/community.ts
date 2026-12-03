import * as express from 'express'
import { DocumentType } from '@typegoose/typegoose'
import { syncHandler, AuthenticatedRequest, RequestHandler } from './utils'
import { tokenAuth, tryy } from './middlewares'
import { ClientError, EntityNotFound, HttpCodeError, Unauthorized } from './errorHandlers'
import { COMMUNITY_CATEGORIES, COMMUNITY_DIFFICULTIES, UserChallenge, UserChallengeModel } from '../../models/creatorChallenge'
import { CommunityComment, CommunityCommentModel, CommunityFavoriteModel, CommunityRatingModel, MAX_COMMENT_LENGTH } from '../../models/community'
import { relevanceExpression } from './communityRanking'
import { User, UserModel } from '../../models/user'

/**
 * Community of challenges: the 2019 "published levels" (publish with categories and difficulty, search,
 * filter, sort, rate, comment, download) built on top of the challenges users already share.
 * A published challenge is the same document as its share link, so editing it updates both.
 */
const router = express.Router()

class Forbidden extends HttpCodeError {
  constructor(message = 'Forbidden') {
    super(403, message)
  }
}

const DEFAULT_PAGE_SIZE = 12
const MAX_PAGE_SIZE = 48
const MAX_QUERY_LENGTH = 80
const MAX_COMMENTS = 200

type Author = { nickName: string, avatarURL: string | null }
type ChallengeDoc = DocumentType<UserChallenge>

const optionalAuth = tryy(tokenAuth)
const requireUser: RequestHandler = (req: AuthenticatedRequest, _res, next) => req.user ? next() : next(new Unauthorized())

const sameId = (a: any, b: any) => !!a && !!b && String(a._id || a) === String(b._id || b)

/** Only the public part of a profile ever leaves the server. */
const authorOf = (user: any): Author => ({
  nickName: user?.profile?.nickName || '?',
  avatarURL: user?.profile?.avatarURL || null
})

const authorsById = async (ids: any[]): Promise<Map<string, Author>> => {
  const users = await UserModel.find({ _id: { $in: ids } }).select('profile').lean().exec()
  return new Map(users.map((user: any) => [String(user._id), authorOf(user)]))
}

const statsOf = (challenge: Partial<UserChallenge>) => ({
  ratingAvg: challenge.community?.ratingAvg || 0,
  ratingCount: challenge.community?.ratingCount || 0,
  commentCount: challenge.community?.commentCount || 0,
  favoriteCount: challenge.community?.favoriteCount || 0,
  plays: challenge.community?.plays || 0,
  downloads: challenge.community?.downloads || 0
})

/** Which of these challenges the user marked as favorite (nobody, if there is no session). */
const favoritesOf = async (user: any, sharedIds: string[]): Promise<Set<string>> => {
  if (!user || !sharedIds.length) return new Set()
  const favorites = await CommunityFavoriteModel.find({ user: user._id, challenge: { $in: sharedIds } }).select('challenge').lean().exec()
  return new Set(favorites.map(favorite => favorite.challenge))
}

const summaryOf = (challenge: any, author: Author, isFavorite = false, isMine = false) => ({
  sharedId: challenge.sharedId,
  title: challenge.title,
  description: (challenge.statement?.description || '').slice(0, 200),
  sceneType: challenge.scene?.type,
  map: challenge.scene?.maps?.[0] || [],
  scenarios: challenge.scene?.maps?.length || 0,
  categories: challenge.publication?.categories || [],
  difficulty: challenge.publication?.difficulty || null,
  publishedAt: challenge.publication?.publishedAt || null,
  published: !!challenge.publication,
  isFavorite,
  /** The viewer is the author: the app offers to edit it. */
  isMine,
  author,
  stats: statsOf(challenge)
})

/** The challenge as the app serializes it (the same shape the share link returns). */
const serializedChallenge = (challenge: any) => {
  const { fileVersion, title, statement, scene, toolbox, stepByStep, predefinedSolution, assesments, sharedId } = challenge
  const fields: any = { fileVersion, title, statement, scene, toolbox, stepByStep, predefinedSolution, assesments, sharedId }
  Object.keys(fields).forEach(key => { if (fields[key] === undefined || fields[key] === null) delete fields[key] })
  return fields
}

const findChallenge = async (sharedId: string): Promise<ChallengeDoc> => {
  const challenge = await UserChallengeModel.findOne({ sharedId }).exec()
  if (!challenge) throw new EntityNotFound('Challenge', sharedId)
  return challenge
}

const findPublished = async (sharedId: string): Promise<ChallengeDoc> => {
  const challenge = await UserChallengeModel.findOne({ sharedId, publication: { $exists: true } }).exec()
  if (!challenge) throw new EntityNotFound('Published challenge', sharedId)
  return challenge
}

const ownedChallenge = async (sharedId: string, user: DocumentType<User>) => {
  const challenge = await findChallenge(sharedId)
  if (!sameId(challenge.user, user)) throw new Forbidden('Only the author can do this')
  return challenge
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : undefined

const intParam = (value: unknown, fallback: number, min: number, max: number) => {
  const number = parseInt(String(value), 10)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

// ---------- Discovering ----------

const DAY_MS = 24 * 60 * 60 * 1000
/** Tabs of the explore page: published in the last N days. Anything else means "all time". */
const PERIOD_DAYS: Record<string, number> = { month: 30, year: 365 }
const SORTS = ['relevance', 'recent', 'oldest', 'rating', 'popular'] as const

const sortStages = (sort: unknown): any[] => {
  const wanted = oneOf(sort, SORTS) || 'relevance'
  const newest = { 'publication.publishedAt': -1, _id: -1 }
  switch (wanted) {
    case 'recent': return [{ $sort: newest }]
    case 'oldest': return [{ $sort: { 'publication.publishedAt': 1, _id: 1 } }]
    case 'rating': return [{ $sort: { 'community.ratingAvg': -1, 'community.ratingCount': -1, ...newest } }]
    case 'popular': return [
      { $addFields: { popularity: { $add: [{ $ifNull: ['$community.plays', 0] }, { $ifNull: ['$community.downloads', 0] }] } } },
      { $sort: { popularity: -1, ...newest } }
    ]
    default: return [
      { $addFields: { relevance: relevanceExpression() } },
      { $sort: { relevance: -1, ...newest } }
    ]
  }
}

/** Runs an aggregation that ends in challenges and answers one page of them, as summaries. */
const challengePage = async (model: { aggregate: (pipeline: any[]) => any }, pipeline: any[], page: number, pageSize: number, user?: any) => {
  const [result] = await model.aggregate([
    ...pipeline,
    { $facet: { items: [{ $skip: page * pageSize }, { $limit: pageSize }], total: [{ $count: 'count' }] } }
  ]).exec()

  const items: any[] = result?.items || []
  const [authors, favorites] = await Promise.all([
    authorsById(items.map(item => item.user)),
    favoritesOf(user, items.map(item => item.sharedId))
  ])
  return {
    items: items.map(item => summaryOf(item, authors.get(String(item.user)) || authorOf(null), favorites.has(item.sharedId), sameId(item.user, user))),
    total: result?.total?.[0]?.count || 0,
    page,
    pageSize
  }
}

router.get('/community/challenges', optionalAuth, syncHandler(async (req: AuthenticatedRequest, res) => {
  const { q, category, difficulty, scene, sort, period } = req.query
  const page = intParam(req.query.page, 0, 0, 10_000)
  const pageSize = intParam(req.query.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE)

  const match: any = { publication: { $exists: true } }
  const text = typeof q === 'string' ? q.trim().slice(0, MAX_QUERY_LENGTH) : ''
  if (text) {
    const regex = new RegExp(escapeRegExp(text), 'i')
    match.$or = [{ title: regex }, { 'statement.description': regex }, { 'statement.clue': regex }]
  }
  const wantedCategory = oneOf(category, COMMUNITY_CATEGORIES)
  if (wantedCategory) match['publication.categories'] = wantedCategory
  const wantedDifficulty = oneOf(difficulty, COMMUNITY_DIFFICULTIES)
  if (wantedDifficulty) match['publication.difficulty'] = wantedDifficulty
  if (typeof scene === 'string' && scene) match['scene.type'] = scene
  const days = typeof period === 'string' ? PERIOD_DAYS[period] : undefined
  if (days) match['publication.publishedAt'] = { $gte: new Date(Date.now() - days * DAY_MS) }

  res.json(await challengePage(UserChallengeModel, [{ $match: match }, ...sortStages(sort)], page, pageSize, req.user))
}))

router.get('/community/mine', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenges = await UserChallengeModel.find({ user: req.user._id }).sort({ _id: -1 }).lean().exec()
  const author = authorOf(req.user)
  const favorites = await favoritesOf(req.user, challenges.map(challenge => challenge.sharedId))
  res.json({ items: challenges.map(challenge => summaryOf(challenge, author, favorites.has(challenge.sharedId), true)) })
}))

router.get('/community/challenges/:sharedId', optionalAuth, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findPublished(req.params.sharedId)
  const owner = await UserModel.findById(challenge.user).select('profile').lean().exec()
  const rating = req.user ? await CommunityRatingModel.findOne({ challenge: challenge.sharedId, user: req.user._id }).lean().exec() : null
  const favorites = await favoritesOf(req.user, [challenge.sharedId])
  res.json({
    challenge: serializedChallenge(challenge.toObject()),
    ...summaryOf(challenge.toObject(), authorOf(owner), favorites.has(challenge.sharedId), sameId(challenge.user, req.user)),
    isOwner: sameId(challenge.user, req.user),
    myRating: rating?.stars || null
  })
}))

const countUse = (field: 'plays' | 'downloads') => syncHandler(async (req, res) => {
  const updated = await UserChallengeModel.updateOne(
    { sharedId: req.params.sharedId, publication: { $exists: true } },
    { $inc: { [`community.${field}`]: 1 } }
  ).exec()
  if (!updated.n) throw new EntityNotFound('Published challenge', req.params.sharedId)
  res.status(204).end()
})

router.post('/community/challenges/:sharedId/plays', countUse('plays'))
router.post('/community/challenges/:sharedId/downloads', countUse('downloads'))

// ---------- Publishing ----------

const validPublication = (body: any) => {
  const categories: unknown[] = Array.isArray(body?.categories) ? body.categories : []
  const uniqueCategories = Array.from(new Set(categories))
  if (!uniqueCategories.length || uniqueCategories.some(category => !oneOf(category, COMMUNITY_CATEGORIES)))
    throw new ClientError(`categories must be a non empty list of: ${COMMUNITY_CATEGORIES.join(', ')}`)
  const difficulty = oneOf(body?.difficulty, COMMUNITY_DIFFICULTIES)
  if (!difficulty) throw new ClientError(`difficulty must be one of: ${COMMUNITY_DIFFICULTIES.join(', ')}`)
  // Kept in the canonical order so filters and the UI always agree.
  return { categories: COMMUNITY_CATEGORIES.filter(category => uniqueCategories.includes(category)), difficulty }
}

router.put('/community/challenges/:sharedId/publication', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await ownedChallenge(req.params.sharedId, req.user)
  const { categories, difficulty } = validPublication(req.body)
  const publishedAt = challenge.publication?.publishedAt || new Date()
  await UserChallengeModel.updateOne({ _id: challenge._id }, { $set: { publication: { categories, difficulty, publishedAt } } }).exec()
  res.json({ categories, difficulty, publishedAt })
}))

router.delete('/community/challenges/:sharedId/publication', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await ownedChallenge(req.params.sharedId, req.user)
  await UserChallengeModel.updateOne({ _id: challenge._id }, { $unset: { publication: 1 } }).exec()
  res.json({ published: false })
}))

// ---------- Rating ----------

router.put('/community/challenges/:sharedId/rating', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findPublished(req.params.sharedId)
  const stars = req.body?.stars
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new ClientError('stars must be a whole number from 1 to 5')
  if (sameId(challenge.user, req.user)) throw new Forbidden('Authors cannot rate their own challenges')

  await CommunityRatingModel.updateOne(
    { challenge: challenge.sharedId, user: req.user._id },
    { $set: { stars } },
    { upsert: true }
  ).exec()
  const [aggregate] = await CommunityRatingModel.aggregate([
    { $match: { challenge: challenge.sharedId } },
    { $group: { _id: null, avg: { $avg: '$stars' }, count: { $sum: 1 } } }
  ]).exec()
  const ratingAvg = Math.round((aggregate?.avg || 0) * 100) / 100
  const ratingCount = aggregate?.count || 0
  await UserChallengeModel.updateOne({ _id: challenge._id }, { $set: { 'community.ratingAvg': ratingAvg, 'community.ratingCount': ratingCount } }).exec()
  res.json({ ratingAvg, ratingCount, myRating: stars })
}))

// ---------- Favorites ----------

const recountFavorites = async (challenge: ChallengeDoc) => {
  const favoriteCount = await CommunityFavoriteModel.countDocuments({ challenge: challenge.sharedId }).exec()
  await UserChallengeModel.updateOne({ _id: challenge._id }, { $set: { 'community.favoriteCount': favoriteCount } }).exec()
  return favoriteCount
}

router.put('/community/challenges/:sharedId/favorite', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findPublished(req.params.sharedId)
  await CommunityFavoriteModel.updateOne({ challenge: challenge.sharedId, user: req.user._id }, { $setOnInsert: { challenge: challenge.sharedId, user: req.user._id } }, { upsert: true }).exec()
  res.json({ isFavorite: true, favoriteCount: await recountFavorites(challenge) })
}))

// Removing works even if the challenge stopped being published.
router.delete('/community/challenges/:sharedId/favorite', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findChallenge(req.params.sharedId)
  await CommunityFavoriteModel.deleteOne({ challenge: challenge.sharedId, user: req.user._id }).exec()
  res.json({ isFavorite: false, favoriteCount: await recountFavorites(challenge) })
}))

/** The favorites of the user, the latest marked first. Challenges that are no longer published are left out. */
router.get('/community/favorites', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const page = intParam(req.query.page, 0, 0, 10_000)
  const pageSize = intParam(req.query.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE)
  res.json(await challengePage(CommunityFavoriteModel, [
    { $match: { user: req.user._id } },
    { $lookup: { from: 'userChallenges', localField: 'challenge', foreignField: 'sharedId', as: 'found' } },
    { $unwind: '$found' },
    { $match: { 'found.publication': { $exists: true } } },
    { $replaceRoot: { newRoot: { $mergeObjects: ['$found', { favoritedAt: '$createdAt' }] } } },
    { $sort: { favoritedAt: -1, _id: -1 } }
  ], page, pageSize, req.user))
}))

// ---------- Comments ----------

const commentJson = (comment: Partial<CommunityComment> & { _id?: any }, author: Author, canDelete: boolean) => ({
  id: String(comment._id),
  text: comment.text,
  createdAt: comment.createdAt,
  author,
  canDelete
})

const recountComments = async (challenge: ChallengeDoc) => {
  const commentCount = await CommunityCommentModel.countDocuments({ challenge: challenge.sharedId }).exec()
  await UserChallengeModel.updateOne({ _id: challenge._id }, { $set: { 'community.commentCount': commentCount } }).exec()
}

router.get('/community/challenges/:sharedId/comments', optionalAuth, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findPublished(req.params.sharedId)
  const comments = await CommunityCommentModel.find({ challenge: challenge.sharedId }).sort({ createdAt: -1, _id: -1 }).limit(MAX_COMMENTS).lean().exec()
  const authors = await authorsById(comments.map(comment => comment.user))
  const isOwner = sameId(challenge.user, req.user)
  res.json(comments.map(comment => commentJson(comment, authors.get(String(comment.user)) || authorOf(null), isOwner || sameId(comment.user, req.user))))
}))

router.post('/community/challenges/:sharedId/comments', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findPublished(req.params.sharedId)
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
  if (!text) throw new ClientError('text is required')
  if (text.length > MAX_COMMENT_LENGTH) throw new ClientError(`text must have at most ${MAX_COMMENT_LENGTH} characters`)
  const comment = await CommunityCommentModel.create({ challenge: challenge.sharedId, user: req.user._id, text })
  await recountComments(challenge)
  res.json(commentJson(comment.toObject(), authorOf(req.user), true))
}))

router.delete('/community/challenges/:sharedId/comments/:commentId', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findChallenge(req.params.sharedId)
  const comment = /^[a-f0-9]{24}$/i.test(req.params.commentId)
    ? await CommunityCommentModel.findOne({ _id: req.params.commentId, challenge: challenge.sharedId }).exec()
    : null
  if (!comment) throw new EntityNotFound('Comment', req.params.commentId)
  // Moderation: the challenge author can remove any comment on it.
  if (!sameId(comment.user, req.user) && !sameId(challenge.user, req.user)) throw new Forbidden('Only the comment or challenge author can delete it')
  await comment.deleteOne()
  await recountComments(challenge)
  res.json({ deleted: true })
}))

export default router
