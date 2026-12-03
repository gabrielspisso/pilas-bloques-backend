import { prop, getModelForClass, modelOptions, index, Ref } from '@typegoose/typegoose'
import { User } from './user'

export const MAX_COMMENT_LENGTH = 500

/** One rating per user and challenge (the challenge is referenced by its sharedId). */
@modelOptions({ schemaOptions: { collection: 'communityRatings', timestamps: true } })
@index({ challenge: 1, user: 1 }, { unique: true })
export class CommunityRating {
    @prop({ required: true, index: true })
    challenge: string
    @prop({ ref: () => User, required: true })
    user: Ref<User>
    @prop({ required: true, min: 1, max: 5 })
    stars: number
}

@modelOptions({ schemaOptions: { collection: 'communityComments', timestamps: true } })
export class CommunityComment {
    @prop({ required: true, index: true })
    challenge: string
    @prop({ ref: () => User, required: true })
    user: Ref<User>
    @prop({ required: true, maxlength: MAX_COMMENT_LENGTH })
    text: string
    createdAt?: Date
}

/** A user's favorite challenges (the challenge is referenced by its sharedId). */
@modelOptions({ schemaOptions: { collection: 'communityFavorites', timestamps: true } })
@index({ challenge: 1, user: 1 }, { unique: true })
export class CommunityFavorite {
    @prop({ required: true, index: true })
    challenge: string
    @prop({ ref: () => User, required: true, index: true })
    user: Ref<User>
}

export const CommunityRatingModel = getModelForClass(CommunityRating)
export const CommunityCommentModel = getModelForClass(CommunityComment)
export const CommunityFavoriteModel = getModelForClass(CommunityFavorite)
