import { prop, getModelForClass, Severity, modelOptions, Ref } from '@typegoose/typegoose'
import { User } from './user'

//This is duplicated in pilas react, remember to unificar when making the monorepo :)
const sceneTypes = ["Lita", "Duba", "Toto", "Coty", "Manic", "Chuy", "Yvoty", "Capy", "Custom"] as const //Used for file validity checking
export type SceneType = typeof sceneTypes[number]

type Cell = string

export type SceneMap = Cell[][]

export type Scene = {
    type: SceneType
    maps: SceneMap[]
}

type Assesments = {
    itWorks?: boolean, // old "debeFelicitar", default true
    decomposition?: DecompositionAssessment,
    simpleRepetition?: boolean,
    conditionalRepetition?: boolean,
    conditionalAlternative?: boolean,
}

type DecompositionAssessment = { maxProgramLength: number }

/** Teaching concepts a published challenge works on (same six as the 2019 community). Translated by the app. */
export const COMMUNITY_CATEGORIES = ['basicMoves', 'procedures', 'repetitions', 'alternatives', 'sensors', 'values'] as const
export const COMMUNITY_DIFFICULTIES = ['introductory', 'intermediate', 'advanced'] as const
export type CommunityCategory = typeof COMMUNITY_CATEGORIES[number]
export type CommunityDifficulty = typeof COMMUNITY_DIFFICULTIES[number]

/** Present only while the challenge is published in the community. */
export type Publication = {
    categories: CommunityCategory[]
    difficulty: CommunityDifficulty
    publishedAt: Date
}

/** Counters kept by the server; clients can never write them. Missing counters mean 0. */
export type CommunityStats = {
    ratingAvg?: number
    ratingCount?: number
    commentCount?: number
    favoriteCount?: number
    plays?: number
    downloads?: number
}

/** Fields a client may never set through the challenge body. */
export const SERVER_ONLY_FIELDS = ['_id', 'user', 'publication', 'community'] as const

@modelOptions({ schemaOptions: { collection: 'userChallenges' }, options: { allowMixed: Severity.ALLOW } })
export class UserChallenge {
    @prop({ required: true, unique: true })
    sharedId: string
    @prop({ required: true })
    fileVersion: number
    @prop({ required: true })
    title: string
    @prop({ required: true })
    statement: {
        description: string,
        clue?: string
    }
    @prop({ required: true })
    scene: Scene
    @prop({ required: true })
    toolbox: {
        blocks: string[], // for now, block ids, future: could be objects.
        categorized?: boolean // default true
    }
    @prop()
    stepByStep: boolean
    @prop()
    predefinedSolution: string
    @prop()
    assesments: Assesments
    @prop({ ref: () => User })
    user: Ref<User>
    // Stored like the other nested fields of this model (mixed), so updates with dotted paths keep every field.
    @prop()
    publication?: Publication
    @prop()
    community?: CommunityStats
}


export const UserChallengeModel = getModelForClass<typeof UserChallenge>(UserChallenge)