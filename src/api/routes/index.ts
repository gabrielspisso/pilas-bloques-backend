import * as express from 'express'
import serverErrorHandler from './errorHandlers'
import auth from './auth'
import solutions from './solutions'
import userIp from './ip'
import status from '../../utils/status'
import userChallenges from './userChallenges'
import community from './community'

const router = express.Router()

router.use(express.json())
router.use(status('pilas-bloques-api'))
router.use(auth)
router.use(solutions)
router.use(userChallenges)
router.use(community)
router.use(serverErrorHandler)
router.use(userIp)

export default router