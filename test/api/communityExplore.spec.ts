import * as mongoose from 'mongoose'
import describeApi from './describeApi'
import { userJson } from './sessionMock'
import { authenticate } from './utils'
import { UserChallengeModel } from '../../src/models/creatorChallenge'
import { RELEVANCE, relevanceExpression, relevanceScore } from '../../src/api/routes/communityRanking'

const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY)

describe('relevanceScore', () => {
  const now = new Date('2026-12-01T12:00:00Z')
  const published = (days: number) => new Date(now.getTime() - days * DAY)
  const score = (stats: any, days = 0) => relevanceScore(stats, published(days), now)

  test('a fresh challenge without activity has a finite, positive score', () => {
    expect(score({})).toBeGreaterThan(0)
    expect(Number.isFinite(score(undefined as any))).toBe(true)
  })

  test('a single perfect rating does not beat many good ones', () => {
    expect(score({ ratingAvg: 5, ratingCount: 1 }, 60)).toBeLessThan(score({ ratingAvg: 4.5, ratingCount: 30 }, 60))
  })

  test('every kind of activity raises it', () => {
    const base = score({}, 60)
    for (const field of ['plays', 'downloads', 'favoriteCount', 'commentCount']) {
      expect(score({ [field]: 10 }, 60)).toBeGreaterThan(base)
    }
    expect(score({ favoriteCount: 10 }, 60)).toBeGreaterThan(score({ plays: 10 }, 60))
  })

  test('freshness fades with the days but never makes it negative', () => {
    expect(score({}, 0)).toBeGreaterThan(score({}, 30))
    expect(score({}, 30)).toBeGreaterThan(score({}, 400))
    expect(score({}, 400)).toBeGreaterThan(0)
  })

  test('a challenge published in the future counts as new, not as an error', () => {
    expect(score({}, -5)).toBeCloseTo(score({}, 0))
  })

  test('uses the documented weights', () => {
    const expected = (3 * RELEVANCE.priorWeight) / RELEVANCE.priorWeight + RELEVANCE.freshnessWeight
    expect(relevanceScore({}, now, now)).toBeCloseTo(expected)
  })
})

describeApi('Community explore', (request, { authenticated, token }) => {
  const challengeJson = (title: string) => ({
    fileVersion: 1,
    title,
    statement: { description: `Enunciado de ${title}` },
    scene: { type: 'Lita', maps: [[['A', 'L', '-'], ['-', 'T', 'E']]] },
    toolbox: { blocks: ['MoverACasillaDerecha', 'AgarrarLechuga'] },
    stepByStep: true
  })
  const publication = { categories: ['basicMoves'], difficulty: 'introductory' }

  const otherUser = async (name = 'otra') => {
    const { body } = await request().post('/register')
      .send({ ...userJson, username: name, profile: { nickName: `Docente ${name}`, avatarURL: 'avatar.png' } })
      .expect(200)
    return body.token as string
  }

  /** Shares and publishes a challenge, with the given age and counters (set directly: clients can't write them). */
  const published = async (title: string, options: { days?: number, community?: any, userToken?: string } = {}) => {
    const { days = 0, community, userToken = token() } = options
    const { body } = await request().post(authenticate('/userChallenge', userToken)).send(challengeJson(title)).expect(200)
    await request().put(authenticate(`/community/challenges/${body.sharedId}/publication`, userToken)).send(publication).expect(200)
    const set: any = { 'publication.publishedAt': daysAgo(days) }
    if (community) set.community = community
    await UserChallengeModel.updateOne({ sharedId: body.sharedId }, { $set: set }).exec()
    return body.sharedId as string
  }

  const titles = async (query = '') => {
    const { body } = await request().get(`/community/challenges${query}`).expect(200)
    return body.items.map((item: any) => item.title) as string[]
  }

  describe('period', () => {
    beforeEach(async () => {
      await published('de esta semana', { days: 3 })
      await published('de hace tres meses', { days: 90 })
      await published('de hace dos años', { days: 730 })
    })

    test('month: published in the last 30 days', async () => {
      expect(await titles('?period=month&sort=recent')).toEqual(['de esta semana'])
    })

    test('year: published in the last 365 days', async () => {
      expect(await titles('?period=year&sort=recent')).toEqual(['de esta semana', 'de hace tres meses'])
    })

    test('all, or nothing, or something unknown: every published challenge', async () => {
      const expected = ['de esta semana', 'de hace tres meses', 'de hace dos años']
      expect(await titles('?period=all&sort=recent')).toEqual(expected)
      expect(await titles('?sort=recent')).toEqual(expected)
      expect(await titles('?period=decade&sort=recent')).toEqual(expected)
    })

    test('the total counts only the period', async () => {
      const { body } = await request().get('/community/challenges?period=year').expect(200)
      expect(body.total).toBe(2)
    })
  })

  describe('sorting', () => {
    beforeEach(async () => {
      await published('viejo y querido', { days: 100, community: { ratingAvg: 4.8, ratingCount: 12, plays: 40 } })
      await published('nuevo sin nada', { days: 1 })
      await published('medio', { days: 20, community: { ratingAvg: 3, ratingCount: 3, plays: 5 } })
    })

    test('recent: newest first', async () => {
      expect(await titles('?sort=recent')).toEqual(['nuevo sin nada', 'medio', 'viejo y querido'])
    })

    test('oldest: oldest first', async () => {
      expect(await titles('?sort=oldest')).toEqual(['viejo y querido', 'medio', 'nuevo sin nada'])
    })

    test('rating: best rated first, with the most votes breaking ties', async () => {
      expect(await titles('?sort=rating')).toEqual(['viejo y querido', 'medio', 'nuevo sin nada'])
      const sharedId = await published('empate', { days: 50, community: { ratingAvg: 3, ratingCount: 9 } })
      expect(sharedId).toBeTruthy()
      expect((await titles('?sort=rating')).indexOf('empate')).toBeLessThan((await titles('?sort=rating')).indexOf('medio'))
    })

    test('popular keeps working: most played and downloaded first', async () => {
      expect((await titles('?sort=popular'))[0]).toBe('viejo y querido')
    })

    test('relevance is the default, and matches the documented score', async () => {
      const { body } = await request().get('/community/challenges?limit=48').expect(200)
      const docs = await UserChallengeModel.find({}).lean().exec()
      const expected = docs
        .map((doc: any) => ({ title: doc.title, score: relevanceScore(doc.community, doc.publication.publishedAt) }))
        .sort((a, b) => b.score - a.score)
        .map(item => item.title)
      expect(body.items.map((item: any) => item.title)).toEqual(expected)
      expect(await titles('?sort=relevance')).toEqual(expected)
    })

    test('an unknown sort falls back to relevance', async () => {
      expect(await titles('?sort=nonsense')).toEqual(await titles('?sort=relevance'))
    })

    test('the database computes the same score as the reference function', async () => {
      const [doc] = await UserChallengeModel.aggregate([
        { $match: { title: 'viejo y querido' } },
        { $addFields: { score: relevanceExpression(new Date()) } }
      ]).exec()
      expect(doc.score).toBeCloseTo(relevanceScore(doc.community, doc.publication.publishedAt), 5)
    })

    test('favorites make a challenge rank higher', async () => {
      const { sharedId } = (await UserChallengeModel.findOne({ title: 'medio' }).lean().exec()) as any
      const before = await titles()
      await UserChallengeModel.updateOne({ sharedId }, { $set: { 'community.favoriteCount': 500 } }).exec()
      const after = await titles()
      expect(after.indexOf('medio')).toBeLessThan(before.indexOf('medio'))
    })
  })

  describe('ownership', () => {
    test('each challenge says if the viewer is its author', async () => {
      const own = await published('mío')
      const other = await otherUser('ajena')
      const theirs = await published('de otra', { userToken: other })

      const asAuthor = (await request().get(authenticate('/community/challenges', token())).expect(200)).body.items
      const asOther = (await request().get(authenticate('/community/challenges', other)).expect(200)).body.items
      const anonymous = (await request().get('/community/challenges').expect(200)).body.items
      const flags = (items: any[]) => items.reduce((all, item) => ({ ...all, [item.sharedId]: item.isMine }), {})

      expect(flags(asAuthor)).toEqual({ [own]: true, [theirs]: false })
      expect(flags(asOther)).toEqual({ [own]: false, [theirs]: true })
      expect(flags(anonymous)).toEqual({ [own]: false, [theirs]: false })
    })

    test('the detail, the favorites and "mine" agree', async () => {
      const own = await published('mío')
      await request().put(authenticate(`/community/challenges/${own}/favorite`, token())).expect(200)

      const detail = await request().get(authenticate(`/community/challenges/${own}`, token())).expect(200)
      const favorites = await request().get(`/community/favorites?access_token=${token()}`).expect(200)
      const mine = await request().get(authenticate('/community/mine', token())).expect(200)

      expect(detail.body.isMine).toBe(true)
      expect(favorites.body.items[0].isMine).toBe(true)
      expect(mine.body.items[0].isMine).toBe(true)
    })

    test('editing a published challenge keeps it published', async () => {
      const own = await published('antes')
      const before = (await request().get(`/community/challenges/${own}`).expect(200)).body

      await request().put(authenticate(`/userChallenge/${own}`, token()))
        .send({ ...challengeJson('después'), sharedId: own }).expect(200)

      const after = (await request().get(`/community/challenges/${own}`).expect(200)).body
      expect(after.title).toBe('después')
      expect(after.categories).toEqual(before.categories)
      expect(after.difficulty).toBe(before.difficulty)
      expect(after.publishedAt).toBe(before.publishedAt)
    })

    test('someone else saving over it does not change it: they get a copy', async () => {
      const own = await published('original')
      const other = await otherUser('copista')

      const copy = (await request().put(authenticate(`/userChallenge/${own}`, other)).send(challengeJson('copia')).expect(200)).body

      expect(copy.sharedId).not.toBe(own)
      expect((await request().get(`/community/challenges/${own}`).expect(200)).body.title).toBe('original')
    })
  })

  describe('favorites', () => {
    let sharedId: string
    let author: string
    beforeEach(async () => {
      author = await otherUser('autora')
      sharedId = await published('para guardar', { userToken: author })
    })

    const favorite = (id = sharedId, userToken = token()) => request().put(authenticate(`/community/challenges/${id}/favorite`, userToken))
    const unfavorite = (id = sharedId, userToken = token()) => request().delete(authenticate(`/community/challenges/${id}/favorite`, userToken))
    const mine = (query = '', userToken = token()) => request().get(`/community/favorites${query}${query ? '&' : '?'}access_token=${userToken}`)
    const stateInList = async (userToken?: string) => {
      const url = userToken ? authenticate('/community/challenges', userToken) : '/community/challenges'
      const { body } = await request().get(url).expect(200)
      return body.items.find((item: any) => item.sharedId === sharedId)
    }

    test('marks and unmarks, and counts', async () => {
      const marked = await favorite().expect(200)
      expect(marked.body).toEqual({ isFavorite: true, favoriteCount: 1 })

      expect((await stateInList(token())).isFavorite).toBe(true)
      expect((await stateInList(token())).stats.favoriteCount).toBe(1)

      const removed = await unfavorite().expect(200)
      expect(removed.body).toEqual({ isFavorite: false, favoriteCount: 0 })
      expect((await stateInList(token())).isFavorite).toBe(false)
    })

    test('marking twice counts once', async () => {
      await favorite().expect(200)
      const again = await favorite().expect(200)
      expect(again.body.favoriteCount).toBe(1)
    })

    test('each user has their own favorites', async () => {
      await favorite().expect(200)
      const other = await otherUser('segunda')
      expect((await stateInList(other)).isFavorite).toBe(false)
      expect((await stateInList()).isFavorite).toBe(false)
      await favorite(sharedId, other).expect(200)
      expect((await stateInList(other)).stats.favoriteCount).toBe(2)
    })

    test('the detail says if it is a favorite', async () => {
      await favorite().expect(200)
      const mineDetail = await request().get(authenticate(`/community/challenges/${sharedId}`, token())).expect(200)
      const anonymous = await request().get(`/community/challenges/${sharedId}`).expect(200)
      expect(mineDetail.body.isFavorite).toBe(true)
      expect(anonymous.body.isFavorite).toBe(false)
    })

    test('you need a session', async () => {
      await request().put(`/community/challenges/${sharedId}/favorite`).expect(401)
      await request().delete(`/community/challenges/${sharedId}/favorite`).expect(401)
      await request().get('/community/favorites').expect(401)
    })

    test('only published challenges can be marked', async () => {
      await request().delete(authenticate(`/community/challenges/${sharedId}/publication`, author)).expect(200)
      await favorite().expect(404)
      await favorite('does-not-exist').expect(404)
    })

    test('the list has my favorites, the latest first', async () => {
      const second = await published('segundo', { userToken: author })
      const third = await published('tercero', { userToken: author })
      await favorite(sharedId).expect(200)
      await favorite(third).expect(200)
      await favorite(second).expect(200)

      const { body } = await mine().expect(200)
      expect(body.items.map((item: any) => item.title)).toEqual(['segundo', 'tercero', 'para guardar'])
      expect(body.total).toBe(3)
      expect(body.items.every((item: any) => item.isFavorite)).toBe(true)
      expect(body.items[0].author.nickName).toBe('Docente autora')
    })

    test('the list is paginated', async () => {
      const ids = [sharedId, await published('otro', { userToken: author }), await published('uno más', { userToken: author })]
      for (const id of ids) await favorite(id).expect(200)
      const { body } = await mine('?limit=2&page=1').expect(200)
      expect(body).toMatchObject({ total: 3, page: 1, pageSize: 2 })
      expect(body.items).toHaveLength(1)
    })

    test('an unpublished challenge disappears from the list, and comes back when published again', async () => {
      await favorite().expect(200)
      await request().delete(authenticate(`/community/challenges/${sharedId}/publication`, author)).expect(200)
      expect((await mine().expect(200)).body).toMatchObject({ items: [], total: 0 })

      await request().put(authenticate(`/community/challenges/${sharedId}/publication`, author)).send(publication).expect(200)
      expect((await mine().expect(200)).body.total).toBe(1)
    })

    test('others cannot see my favorites', async () => {
      await favorite().expect(200)
      const other = await otherUser('curiosa')
      expect((await mine('', other).expect(200)).body.total).toBe(0)
    })

    test('you can remove one that is no longer published', async () => {
      await favorite().expect(200)
      await request().delete(authenticate(`/community/challenges/${sharedId}/publication`, author)).expect(200)
      const removed = await unfavorite().expect(200)
      expect(removed.body.isFavorite).toBe(false)
    })

    test('"mine" says which of my challenges I marked', async () => {
      const own = await published('propio')
      await favorite(own).expect(200)
      const { body } = await request().get(authenticate('/community/mine', token())).expect(200)
      expect(body.items.find((item: any) => item.sharedId === own).isFavorite).toBe(true)
    })
  })
})

afterAll(() => mongoose.disconnect())
