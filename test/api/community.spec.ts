import describeApi from './describeApi'
import { userJson } from './sessionMock'
import { authenticate } from './utils'

describeApi('Community', (request, { authenticated, token }) => {

  const challengeJson = (title = 'Lita y las ensaladas') => ({
    fileVersion: 1,
    title,
    statement: { description: 'Ayudá a **Lita** a preparar la ensalada', clue: 'Usá repetir' },
    scene: { type: 'Lita', maps: [[['A', 'L', '-'], ['-', 'T', 'E']]] },
    toolbox: { blocks: ['MoverACasillaDerecha', 'AgarrarLechuga'] },
    stepByStep: true
  })

  const publication = { categories: ['basicMoves', 'repetitions'], difficulty: 'introductory' }

  const share = async (challenge = challengeJson(), userToken = token()) =>
    (await request().post(authenticate('/userChallenge', userToken)).send(challenge).expect(200)).body

  const publish = (sharedId: string, body: any = publication, userToken = token()) =>
    request().put(authenticate(`/community/challenges/${sharedId}/publication`, userToken)).send(body)

  const otherUser = async (name = 'otra') => {
    const { body } = await request().post('/register')
      .send({ ...userJson, username: name, profile: { nickName: `Docente ${name}`, avatarURL: 'avatar.png' } })
      .expect(200)
    return body.token as string
  }

  describe('publishing', () => {
    test('a shared challenge is not listed until its author publishes it', async () => {
      const { sharedId } = await share()
      const before = await request().get('/community/challenges').expect(200)
      expect(before.body).toMatchObject({ items: [], total: 0 })

      await publish(sharedId).expect(200)

      const after = await request().get('/community/challenges').expect(200)
      expect(after.body.total).toBe(1)
      expect(after.body.items[0]).toMatchObject({
        sharedId, title: 'Lita y las ensaladas', sceneType: 'Lita',
        categories: ['basicMoves', 'repetitions'], difficulty: 'introductory',
        author: { nickName: userJson.profile.nickName },
        stats: { ratingAvg: 0, ratingCount: 0, commentCount: 0, plays: 0, downloads: 0 }
      })
      expect(after.body.items[0].map).toEqual([['A', 'L', '-'], ['-', 'T', 'E']])
    })

    test('the author never exposes private user data', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      const list = await request().get('/community/challenges').expect(200)
      const detail = await request().get(`/community/challenges/${sharedId}`).expect(200)
      const text = JSON.stringify([list.body, detail.body])
      expect(text).not.toContain(userJson.parentDNI)
      expect(text).not.toContain('hashedPassword')
      expect(text).not.toContain('salt')
      expect(text).not.toContain(userJson.username)
    })

    test('requires a session', async () => {
      const { sharedId } = await share()
      await request().put(`/community/challenges/${sharedId}/publication`).send(publication).expect(401)
    })

    test('only the author can publish or unpublish', async () => {
      const { sharedId } = await share()
      const other = await otherUser()
      await publish(sharedId, publication, other).expect(403)
      await publish(sharedId).expect(200)
      await request().delete(authenticate(`/community/challenges/${sharedId}/publication`, other)).expect(403)
    })

    test('rejects unknown categories, difficulties or an empty category list', async () => {
      const { sharedId } = await share()
      await publish(sharedId, { categories: ['hacking'], difficulty: 'introductory' }).expect(400)
      await publish(sharedId, { categories: ['basicMoves'], difficulty: 'impossible' }).expect(400)
      await publish(sharedId, { categories: [], difficulty: 'advanced' }).expect(400)
    })

    test('answers 404 for a challenge that does not exist', () =>
      publish('nope').expect(404)
    )

    test('editing the publication keeps its original date; unpublishing hides it', async () => {
      const { sharedId } = await share()
      const first = (await publish(sharedId).expect(200)).body
      const second = (await publish(sharedId, { categories: ['values'], difficulty: 'advanced' }).expect(200)).body
      expect(second.publishedAt).toBe(first.publishedAt)
      expect(second).toMatchObject({ categories: ['values'], difficulty: 'advanced' })

      await request().delete(authenticated(`/community/challenges/${sharedId}/publication`)).expect(200)
      await request().get(`/community/challenges/${sharedId}`).expect(404)
      expect((await request().get('/community/challenges')).body.total).toBe(0)
    })

    test('the challenge body cannot write the publication or the counters', async () => {
      const { sharedId } = await share({ ...challengeJson(), publication: { ...publication, publishedAt: new Date() }, community: { plays: 999 } } as any)
      expect((await request().get('/community/challenges')).body.total).toBe(0)

      await publish(sharedId).expect(200)
      await request().put(authenticated(`/userChallenge/${sharedId}`))
        .send({ ...challengeJson('Editado'), sharedId, community: { plays: 999, ratingAvg: 5 } }).expect(200)
      const { body } = await request().get(`/community/challenges/${sharedId}`).expect(200)
      expect(body.challenge.title).toBe('Editado')
      expect(body.stats.plays).toBe(0)
      expect(body.stats.ratingAvg).toBe(0)
    })
  })

  describe('discovering', () => {
    const seed = async () => {
      const other = await otherUser()
      const a = await share(challengeJson('Ensalada de tomates'))
      const b = await share({ ...challengeJson('Churrascos para Duba'), scene: { type: 'Duba', maps: [[['A', 'P']]] } }, other)
      const c = await share(challengeJson('Repetir en la huerta'))
      await publish(a.sharedId, { categories: ['basicMoves'], difficulty: 'introductory' }).expect(200)
      await publish(b.sharedId, { categories: ['repetitions'], difficulty: 'advanced' }, other).expect(200)
      await publish(c.sharedId, { categories: ['repetitions', 'procedures'], difficulty: 'intermediate' }).expect(200)
      return { a, b, c, other }
    }
    const titles = (body: any) => body.items.map((item: any) => item.title)

    test('searches the title and the statement, ignoring case and regex characters', async () => {
      await seed()
      expect(titles((await request().get('/community/challenges?q=TOMATE')).body)).toEqual(['Ensalada de tomates'])
      // Every seeded statement mentions Lita, so this one finds them through the statement.
      expect((await request().get('/community/challenges?q=lita')).body.total).toBe(3)
      expect((await request().get(`/community/challenges?q=${encodeURIComponent('.*')}`)).body.total).toBe(0)
    })

    test('filters by category, difficulty and character', async () => {
      await seed()
      expect((await request().get('/community/challenges?category=repetitions')).body.total).toBe(2)
      expect(titles((await request().get('/community/challenges?difficulty=advanced')).body)).toEqual(['Churrascos para Duba'])
      expect(titles((await request().get('/community/challenges?scene=Duba')).body)).toEqual(['Churrascos para Duba'])
      expect(titles((await request().get('/community/challenges?category=repetitions&difficulty=intermediate')).body)).toEqual(['Repetir en la huerta'])
    })

    test('sorts by most recent, most popular and best rated', async () => {
      const { a, b, other } = await seed()
      expect(titles((await request().get('/community/challenges')).body)).toEqual(['Repetir en la huerta', 'Churrascos para Duba', 'Ensalada de tomates'])

      await request().post(`/community/challenges/${a.sharedId}/plays`).expect(204)
      await request().post(`/community/challenges/${a.sharedId}/downloads`).expect(204)
      await request().post(`/community/challenges/${b.sharedId}/plays`).expect(204)
      expect(titles((await request().get('/community/challenges?sort=popular')).body)[0]).toBe('Ensalada de tomates')

      await request().put(authenticate(`/community/challenges/${a.sharedId}/rating`, other)).send({ stars: 2 }).expect(200)
      await request().put(authenticated(`/community/challenges/${b.sharedId}/rating`)).send({ stars: 5 }).expect(200)
      expect(titles((await request().get('/community/challenges?sort=rating')).body).slice(0, 2)).toEqual(['Churrascos para Duba', 'Ensalada de tomates'])
    })

    test('paginates', async () => {
      await seed()
      const page0 = (await request().get('/community/challenges?limit=2&page=0')).body
      const page1 = (await request().get('/community/challenges?limit=2&page=1')).body
      expect(page0).toMatchObject({ total: 3, page: 0, pageSize: 2 })
      expect(page0.items).toHaveLength(2)
      expect(page1.items).toHaveLength(1)
    })

    test('the detail has the whole challenge, the author and whether I own it', async () => {
      const { a } = await seed()
      const anonymous = (await request().get(`/community/challenges/${a.sharedId}`).expect(200)).body
      expect(anonymous).toMatchObject({
        challenge: { ...challengeJson('Ensalada de tomates'), sharedId: a.sharedId },
        author: { nickName: userJson.profile.nickName },
        isOwner: false, myRating: null
      })
      expect((await request().get(authenticated(`/community/challenges/${a.sharedId}`))).body.isOwner).toBe(true)
    })

    test('"mine" lists every shared challenge of the user, published or not', async () => {
      const { a, c } = await seed()
      await share(challengeJson('Sin publicar'))
      await request().get('/community/mine').expect(401)
      const { body } = await request().get(authenticated('/community/mine')).expect(200)
      expect(body.items.map((item: any) => [item.title, item.published]).sort()).toEqual([
        ['Ensalada de tomates', true], ['Repetir en la huerta', true], ['Sin publicar', false]
      ])
      expect(body.items.map((item: any) => item.sharedId)).toEqual(expect.arrayContaining([a.sharedId, c.sharedId]))
    })

    test('plays and downloads only count for published challenges', async () => {
      const unpublished = await share()
      await request().post(`/community/challenges/${unpublished.sharedId}/plays`).expect(404)
    })
  })

  describe('rating', () => {
    test('one rating per user, which can be changed; the average is kept', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      const first = await otherUser('primera')
      const second = await otherUser('segunda')
      const rate = (userToken: string, stars: number) =>
        request().put(authenticate(`/community/challenges/${sharedId}/rating`, userToken)).send({ stars })

      await rate(first, 5).expect(200)
      await rate(second, 2).expect(200)
      const changed = (await rate(second, 4).expect(200)).body
      expect(changed).toEqual({ ratingAvg: 4.5, ratingCount: 2, myRating: 4 })

      const detail = (await request().get(authenticate(`/community/challenges/${sharedId}`, second))).body
      expect(detail.myRating).toBe(4)
      expect(detail.stats).toMatchObject({ ratingAvg: 4.5, ratingCount: 2 })
    })

    test('the author cannot rate their own challenge', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      await request().put(authenticated(`/community/challenges/${sharedId}/rating`)).send({ stars: 5 }).expect(403)
    })

    test('needs a session and whole stars from 1 to 5', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      const other = await otherUser()
      await request().put(`/community/challenges/${sharedId}/rating`).send({ stars: 3 }).expect(401)
      for (const stars of [0, 6, 2.5, 'cinco'])
        await request().put(authenticate(`/community/challenges/${sharedId}/rating`, other)).send({ stars }).expect(400)
    })
  })

  describe('comments', () => {
    test('anyone reads them, users with a session write them, newest first', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      const other = await otherUser()
      await request().post(`/community/challenges/${sharedId}/comments`).send({ text: 'Hola' }).expect(401)
      await request().post(authenticate(`/community/challenges/${sharedId}/comments`, other)).send({ text: '  Muy bueno para tercer grado  ' }).expect(200)
      await request().post(authenticated(`/community/challenges/${sharedId}/comments`)).send({ text: 'Gracias!' }).expect(200)

      const { body } = await request().get(`/community/challenges/${sharedId}/comments`).expect(200)
      expect(body.map((comment: any) => [comment.author.nickName, comment.text])).toEqual([
        [userJson.profile.nickName, 'Gracias!'], ['Docente otra', 'Muy bueno para tercer grado']
      ])
      expect(body[0]).toHaveProperty('createdAt')
      expect((await request().get(`/community/challenges/${sharedId}`)).body.stats.commentCount).toBe(2)
    })

    test('rejects empty and too long comments', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      await request().post(authenticated(`/community/challenges/${sharedId}/comments`)).send({ text: '   ' }).expect(400)
      await request().post(authenticated(`/community/challenges/${sharedId}/comments`)).send({ text: 'x'.repeat(501) }).expect(400)
    })

    test('the comment author and the challenge author can delete a comment; nobody else', async () => {
      const { sharedId } = await share()
      await publish(sharedId).expect(200)
      const writer = await otherUser('escribe')
      const stranger = await otherUser('ajena')
      const comment = async () => (await request().post(authenticate(`/community/challenges/${sharedId}/comments`, writer)).send({ text: 'Comentario' }).expect(200)).body
      const remove = (id: string, userToken: string) => request().delete(authenticate(`/community/challenges/${sharedId}/comments/${id}`, userToken))

      const first = await comment()
      const second = await comment()
      expect(first).toMatchObject({ canDelete: true })
      await remove(first.id, stranger).expect(403)
      await remove(first.id, writer).expect(200)
      await remove(second.id, token()).expect(200)
      expect((await request().get(`/community/challenges/${sharedId}/comments`)).body).toEqual([])
      expect((await request().get(`/community/challenges/${sharedId}`)).body.stats.commentCount).toBe(0)
    })
  })
})
