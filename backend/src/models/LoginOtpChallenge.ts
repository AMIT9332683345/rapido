import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const loginOtpChallengeSchema = new Schema(
  {
    role: { type: String, enum: ['customer', 'rider'], required: true },
    mobile: { type: String, required: true, match: /^[6-9]\d{9}$/ },
    requestId: { type: String, required: true },
    intent: { type: String, enum: ['login', 'registration'], required: true },
    otpHash: { type: String, required: true, select: false },
    otpExpiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    lastSentAt: { type: Date, required: true },
    windowStart: { type: Date, required: true },
    sends: { type: Number, default: 1 },
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true },
);

loginOtpChallengeSchema.index({ role: 1, mobile: 1 }, { unique: true });
loginOtpChallengeSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export type LoginOtpChallenge = InferSchemaType<typeof loginOtpChallengeSchema>;
export type LoginOtpChallengeDocument = HydratedDocument<LoginOtpChallenge>;

export const LoginOtpChallengeModel = model('LoginOtpChallenge', loginOtpChallengeSchema);
