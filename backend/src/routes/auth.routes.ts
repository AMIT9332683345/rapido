import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { AdminModel } from '../models/Admin.js';
import { LoginOtpChallengeModel } from '../models/LoginOtpChallenge.js';
import { RiderModel } from '../models/Rider.js';
import { UserModel } from '../models/User.js';
import { VehicleModel } from '../models/Vehicle.js';
import { RiderDocumentModel } from '../models/RiderDocument.js';
import { authenticate } from '../middleware/auth.js';
import { authLimiter } from '../middleware/rateLimit.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { HttpError } from '../utils/httpError.js';
import { normalizeMobile } from '../utils/phone.js';
import { signAccessToken } from '../utils/jwt.js';
import { env, isDemoOtpMode } from '../config/env.js';
import {
  generateLoginOtp,
  getDemoOtp,
  hashLoginOtp,
  verifyLoginOtp,
} from '../services/loginOtpService.js';

const router = Router();

const loginSchema = z.object({
  mobile: z.string().min(10, 'Enter your mobile number'),
  password: z.string().min(1, 'Enter your password'),
});

const otpRequestSchema = z.object({
  mobile: z.string().min(10, 'Enter your mobile number'),
  intent: z.enum(['login', 'registration']).default('login'),
});
const vehicleSchema = z.object({
  type: z.enum(['bike', 'scooter']).default('bike'),
  make: z.string().trim().min(2, 'Enter the vehicle make').max(60),
  model: z.string().trim().min(1, 'Enter the vehicle model').max(60),
  registrationNumber: z.string().trim().min(4, 'Enter the registration number').max(16)
    .transform((value) => value.toUpperCase().replace(/\s+/g, '')),
  color: z.string().trim().max(30).nullable().optional(),
  year: z.coerce.number().int().min(1980).max(2100).nullable().optional(),
});
const otpVerifySchema = otpRequestSchema.extend({
  requestId: z.string().uuid(),
  otp: z.string().regex(/^\d{6}$/, 'Enter the 6-digit OTP'),
  name: z.string().trim().min(2, 'Enter your name').max(80).optional(),
  vehicle: vehicleSchema.optional(),
});

function loginPayload(role: 'customer', account: Awaited<ReturnType<typeof UserModel.findById>>): object;
function loginPayload(role: 'rider', account: Awaited<ReturnType<typeof RiderModel.findById>>): object;
function loginPayload(
  role: 'customer' | 'rider',
  account: Awaited<ReturnType<typeof UserModel.findById>> | Awaited<ReturnType<typeof RiderModel.findById>>,
) {
  if (!account) throw HttpError.unauthorized('Account not found');
  if (role === 'customer') {
    return {
      token: signAccessToken({ sub: String(account._id), role }),
      role,
      user: {
        id: String(account._id),
        name: account.name,
        mobile: account.mobile,
        photoUrl: account.photoUrl ?? null,
      },
    };
  }
  const rider = account as NonNullable<Awaited<ReturnType<typeof RiderModel.findById>>>;
  return {
    token: signAccessToken({ sub: String(rider._id), role }),
    role,
    user: {
      id: String(rider._id),
      name: rider.name,
      mobile: rider.mobile,
      photoUrl: rider.photoUrl ?? null,
      status: rider.status,
      isOnline: rider.isOnline,
      rating: rider.rating,
      totalRides: rider.totalRides,
      needsApproval: rider.status !== 'approved',
    },
  };
}

router.post('/:role/request-otp', authLimiter, asyncHandler(async (req, res) => {
  if (!isDemoOtpMode) {
    throw HttpError.unavailable('Demo OTP mode is disabled for this environment.');
  }

  const role = z.enum(['customer', 'rider']).parse(req.params.role);
  const body = otpRequestSchema.parse(req.body);
  const mobile = normalizeMobile(body.mobile);
  let accountExists = false;
  if (role === 'customer') {
    const customer = await UserModel.findOne({ mobile });
    if (customer?.isBlocked) {
      throw HttpError.forbidden('This account is blocked. Please contact support.');
    }
    accountExists = Boolean(customer);
  } else {
    accountExists = Boolean(await RiderModel.exists({ mobile }));
  }

  if (body.intent === 'login' && !accountExists) {
    throw HttpError.notFound('No account found for this mobile number.');
  }

  const now = new Date();
  const cooldownMs = env.LOGIN_OTP_RESEND_SECONDS * 1_000;
  const windowMs = 60 * 60 * 1_000;
  let challenge = await LoginOtpChallengeModel.findOne({ role, mobile }).select('+otpHash');
  if (challenge) {
    const waitMs = cooldownMs - (now.getTime() - challenge.lastSentAt.getTime());
    if (waitMs > 0) {
      const retryAfterSec = Math.ceil(waitMs / 1_000);
      throw new HttpError(429, `Wait ${retryAfterSec}s before requesting another OTP.`, 'OTP_COOLDOWN', { retryAfterSec });
    }
    const inWindow = now.getTime() - challenge.windowStart.getTime() < windowMs;
    if (inWindow && challenge.sends >= env.LOGIN_OTP_MAX_SENDS_PER_HOUR) {
      throw new HttpError(429, 'Too many OTP requests. Try again later.', 'OTP_RATE_LIMIT');
    }
  }

  const otp = generateLoginOtp();
  const otpHash = await hashLoginOtp(otp);
  const requestId = randomUUID();
  const expiresAt = new Date(now.getTime() + env.LOGIN_OTP_TTL_MINUTES * 60_000);
  const purgeAt = new Date(now.getTime() + 24 * 60 * 60_000);
  if (!challenge) {
    try {
      challenge = await LoginOtpChallengeModel.create({
        role,
        mobile,
        requestId,
        intent: body.intent,
        otpHash,
        otpExpiresAt: expiresAt,
        attempts: 0,
        lastSentAt: now,
        windowStart: now,
        sends: 1,
        purgeAt,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      throw new HttpError(429, 'An OTP was just requested. Please wait before trying again.', 'OTP_COOLDOWN');
    }
  } else {
    const inWindow = now.getTime() - challenge.windowStart.getTime() < windowMs;
    const updated = await LoginOtpChallengeModel.findOneAndUpdate(
      { _id: challenge._id, lastSentAt: challenge.lastSentAt },
      {
        $set: {
          requestId,
          intent: body.intent,
          otpHash,
          otpExpiresAt: expiresAt,
          attempts: 0,
          lastSentAt: now,
          windowStart: inWindow ? challenge.windowStart : now,
          sends: inWindow ? challenge.sends + 1 : 1,
          purgeAt,
        },
      },
      { new: true },
    );
    if (!updated) {
      throw new HttpError(429, 'An OTP was just requested. Please wait before trying again.', 'OTP_COOLDOWN');
    }
  }

  res.json({
    ok: true,
    registrationRequired: !accountExists,
    expiresInSeconds: env.LOGIN_OTP_TTL_MINUTES * 60,
    resendInSeconds: env.LOGIN_OTP_RESEND_SECONDS,
    requestId,
    demoOtp: getDemoOtp(otp),
  });
}));

router.post('/:role/verify-otp', authLimiter, asyncHandler(async (req, res) => {
  if (!isDemoOtpMode) {
    throw HttpError.unavailable('Demo OTP mode is disabled for this environment.');
  }

  const role = z.enum(['customer', 'rider']).parse(req.params.role);
  const body = otpVerifySchema.parse(req.body);
  const mobile = normalizeMobile(body.mobile);
  const now = new Date();
  const challenge = await LoginOtpChallengeModel.findOne({
    role,
    mobile,
    requestId: body.requestId,
  }).select('+otpHash');
  if (!challenge || challenge.otpExpiresAt <= now) {
    throw HttpError.unauthorized('OTP expired. Request a new OTP.');
  }
  if (challenge.intent !== body.intent) {
    throw HttpError.unauthorized('This OTP does not belong to the requested authentication flow.');
  }
  if (challenge.attempts >= env.LOGIN_OTP_MAX_ATTEMPTS) {
    throw HttpError.unauthorized('Too many incorrect attempts. Request a new OTP.');
  }
  if (!(await verifyLoginOtp(body.otp, challenge.otpHash))) {
    const attempt = await LoginOtpChallengeModel.updateOne(
      {
        _id: challenge._id,
        requestId: body.requestId,
        otpExpiresAt: { $gt: now },
        attempts: { $lt: env.LOGIN_OTP_MAX_ATTEMPTS },
      },
      { $inc: { attempts: 1 } },
    );
    if (!attempt.modifiedCount) {
      throw HttpError.unauthorized('Too many incorrect attempts. Request a new OTP.');
    }
    throw HttpError.unauthorized('Incorrect OTP.');
  }

  let customer = role === 'customer' ? await UserModel.findOne({ mobile }) : null;
  let rider = role === 'rider' ? await RiderModel.findOne({ mobile }) : null;
  if (customer?.isBlocked) {
    throw HttpError.forbidden('This account is blocked. Please contact support.');
  }

  if (!customer && !rider) {
    if (challenge.intent !== 'registration') {
      throw HttpError.notFound('No account found for this mobile number.');
    }
    if (!body.name) throw HttpError.badRequest('Complete your registration details to continue.');
    if (role === 'rider' && !body.vehicle) {
      throw HttpError.badRequest('Complete your vehicle details to continue.');
    }
    if (role === 'rider' && body.vehicle && await VehicleModel.exists({
      registrationNumber: body.vehicle.registrationNumber,
    })) {
      throw HttpError.conflict('This vehicle registration number is already registered.', 'VEHICLE_EXISTS');
    }
  }

  const consumed = await LoginOtpChallengeModel.findOneAndDelete({
    _id: challenge._id,
    requestId: body.requestId,
    otpHash: challenge.otpHash,
    otpExpiresAt: { $gt: now },
    attempts: { $lt: env.LOGIN_OTP_MAX_ATTEMPTS },
  });
  if (!consumed) throw HttpError.unauthorized('OTP expired or already used. Request a new OTP.');

  if (!customer && !rider) {
    if (role === 'customer') {
      customer = await UserModel.create({ name: body.name!, mobile, lastLoginAt: now });
    } else {
      rider = await RiderModel.create({
        name: body.name!,
        mobile,
        status: 'pending',
        lastLoginAt: now,
      });
      try {
        await VehicleModel.create({
          rider: rider._id,
          ...body.vehicle!,
          color: body.vehicle!.color || null,
          year: body.vehicle!.year || null,
        });
      } catch (error) {
        await RiderModel.deleteOne({ _id: rider._id });
        throw error;
      }
    }
  }

  if (customer) {
    customer.lastLoginAt = now;
    await customer.save();
    res.json(loginPayload('customer', customer));
    return;
  }
  if (!rider) throw HttpError.unauthorized('Account not found');
  rider.lastLoginAt = now;
  await rider.save();
  res.json(loginPayload('rider', rider));
}));

router.post(
  '/admin/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body);
    const mobile = normalizeMobile(body.mobile);
    const admin = await AdminModel.findOne({ mobile }).select('+passwordHash');
    if (!admin || !(await bcrypt.compare(body.password, admin.passwordHash))) {
      throw HttpError.unauthorized('Invalid admin credentials');
    }
    admin.lastLoginAt = new Date();
    await admin.save();

    res.json({
      token: signAccessToken({ sub: String(admin._id), role: 'admin' }),
      role: 'admin',
      user: {
        id: String(admin._id),
        name: admin.name,
        mobile: admin.mobile,
      },
    });
  }),
);

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const auth = req.auth!;
    if (auth.role === 'customer') {
      const user = await UserModel.findById(auth.id).lean();
      if (!user) throw HttpError.unauthorized();
      res.json({
        role: 'customer',
        user: {
          id: String(user._id),
          name: user.name,
          mobile: user.mobile,
          photoUrl: user.photoUrl ?? null,
          isBlocked: user.isBlocked,
        },
      });
      return;
    }
    if (auth.role === 'rider') {
      const rider = await RiderModel.findById(auth.id).lean();
      if (!rider) throw HttpError.unauthorized();
      const [vehicle, documents] = await Promise.all([
        VehicleModel.findOne({ rider: auth.id }).lean(),
        RiderDocumentModel.find({ rider: auth.id })
          .select('kind number frontUrl backUrl status note reviewedAt updatedAt')
          .lean(),
      ]);
      res.json({
        role: 'rider',
        user: {
          id: String(rider._id),
          name: rider.name,
          mobile: rider.mobile,
          photoUrl: rider.photoUrl ?? null,
          status: rider.status,
          rejectionReason: rider.rejectionReason ?? null,
          suspendedReason: rider.suspendedReason ?? null,
          isOnline: rider.isOnline,
          rating: rider.rating,
          ratingCount: rider.ratingCount,
          totalRides: rider.totalRides,
          totalEarnings: rider.totalEarnings,
          needsApproval: rider.status !== 'approved',
          vehicle: vehicle
            ? {
                type: vehicle.type,
                make: vehicle.make,
                model: vehicle.model,
                registrationNumber: vehicle.registrationNumber,
                color: vehicle.color ?? null,
                year: vehicle.year ?? null,
                photoUrl: vehicle.photoUrl ?? null,
              }
            : null,
          documents: documents.map((doc) => ({
            id: String(doc._id),
            kind: doc.kind,
            number: doc.number,
            frontUrl: doc.frontUrl,
            backUrl: doc.backUrl,
            status: doc.status,
            note: doc.note,
            updatedAt: doc.updatedAt,
          })),
        },
      });
      return;
    }

    const admin = await AdminModel.findById(auth.id).lean();
    if (!admin) throw HttpError.unauthorized();
    res.json({
      role: 'admin',
      user: { id: String(admin._id), name: admin.name, mobile: admin.mobile },
    });
  }),
);

export default router;
