import * as express from 'express'
import { DocumentType } from '@typegoose/typegoose'
import { syncHandler, AuthenticatedRequest, RequestHandler } from './utils'
import { tokenAuth, tryy } from './middlewares'
import { ClientError, EntityNotFound, HttpCodeError, Unauthorized } from './errorHandlers'
import { COMMUNITY_CATEGORIES, COMMUNITY_DIFFICULTIES, UserChallenge, UserChallengeModel } from '../../models/creatorChallenge'
import { CommunityComment, CommunityCommentModel, CommunityRatingModel, MAX_COMMENT_LENGTH } from '../../models/community'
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
  plays: challenge.community?.plays || 0,
  downloads: challenge.community?.downloads || 0
})

const summaryOf = (challenge: any, author: Author) => ({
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

router.get('/community/challenges', syncHandler(async (req, res) => {
  const { q, category, difficulty, scene, sort } = req.query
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

  const order: Record<string, any> = {
    recent: { 'publication.publishedAt': -1 },
    popular: { popularity: -1, 'publication.publishedAt': -1 },
    rating: { 'community.ratingAvg': -1, 'community.ratingCount': -1, 'publication.publishedAt': -1 }
  }
  const sortBy = order[typeof sort === 'string' && order[sort] ? sort : 'recent']

  const [result] = await UserChallengeModel.aggregate([
    { $match: match },
    { $addFields: { popularity: { $add: [{ $ifNull: ['$community.plays', 0] }, { $ifNull: ['$community.downloads', 0] }] } } },
    { $sort: sortBy },
    { $facet: { items: [{ $skip: page * pageSize }, { $limit: pageSize }], total: [{ $count: 'count' }] } }
  ]).exec()

  const items: any[] = result?.items || []
  const authors = await authorsById(items.map(item => item.user))
  res.json({
    items: items.map(item => summaryOf(item, authors.get(String(item.user)) || authorOf(null))),
    total: result?.total?.[0]?.count || 0,
    page,
    pageSize
  })
}))

router.get('/community/mine', optionalAuth, requireUser, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenges = await UserChallengeModel.find({ user: req.user._id }).sort({ _id: -1 }).lean().exec()
  const author = authorOf(req.user)
  res.json({ items: challenges.map(challenge => summaryOf(challenge, author)) })
}))

router.get('/community/challenges/:sharedId', optionalAuth, syncHandler(async (req: AuthenticatedRequest, res) => {
  const challenge = await findPublished(req.params.sharedId)
  const owner = await UserModel.findById(challenge.user).select('profile').lean().exec()
  const rating = req.user ? await CommunityRatingModel.findOne({ challenge: challenge.sharedId, user: req.user._id }).lean().exec() : null
  res.json({
    challenge: serializedChallenge(challenge.toObject()),
    ...summaryOf(challenge.toObject(), authorOf(owner)),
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
