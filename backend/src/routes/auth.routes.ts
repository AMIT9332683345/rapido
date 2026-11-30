import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { AdminModel } from '../models/Admin.js';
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
import { env, isProd } from '../config/env.js';

const router = Router();

const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(72, 'Password is too long');

const loginSchema = z.object({
  mobile: z.string().min(10, 'Enter your mobile number'),
  password: z.string().min(1, 'Enter your password'),
});

const otpRequestSchema = z.object({ mobile: z.string().min(10, 'Enter your mobile number') });
const otpVerifySchema = otpRequestSchema.extend({ otp: z.string().regex(/^\d{6}$/, 'Enter the 6-digit OTP') });

function loginPayload(role: 'customer' | 'rider', account: any) {
  return {
    token: signAccessToken({ sub: String(account._id), role }), role,
    user: role === 'customer'
      ? { id: String(account._id), name: account.name, mobile: account.mobile, photoUrl: account.photoUrl ?? null }
      : { id: String(account._id), name: account.name, mobile: account.mobile, photoUrl: account.photoUrl ?? null, status: account.status, isOnline: account.isOnline, rating: account.rating, totalRides: account.totalRides, needsApproval: account.status !== 'approved' },
  };
}

router.post('/:role/request-otp', authLimiter, asyncHandler(async (req, res) => {
  const role = z.enum(['customer', 'rider']).parse(req.params.role);
  const mobile = normalizeMobile(otpRequestSchema.parse(req.body).mobile);
  const Model = role === 'customer' ? UserModel : RiderModel;
  const account = await Model.findOne({ mobile }).select('+loginOtpHash +loginOtpExpiresAt +loginOtpAttempts +loginOtpLastSentAt +loginOtpWindowStart +loginOtpSends');
  if (!account) throw new HttpError(404, 'No account found for this number. Please create an account first.', 'ACCOUNT_NOT_FOUND');
  if (role === 'customer' && (account as any).isBlocked) throw HttpError.forbidden('This account is blocked. Please contact support.');
  const now = new Date();
  const lastSentAt = (account as any).loginOtpLastSentAt as Date | null;
  const cooldownMs = env.LOGIN_OTP_RESEND_SECONDS * 1_000;
  if (lastSentAt && now.getTime() - lastSentAt.getTime() < cooldownMs) {
    const retryAfterSec = Math.ceil((cooldownMs - (now.getTime() - lastSentAt.getTime())) / 1_000);
    throw new HttpError(429, `Wait ${retryAfterSec}s before requesting another OTP.`, 'OTP_COOLDOWN', { retryAfterSec });
  }
  const windowStart = (account as any).loginOtpWindowStart as Date | null;
  const inWindow = Boolean(windowStart && now.getTime() - windowStart.getTime() < 3_600_000);
  const sends = inWindow ? Number((account as any).loginOtpSends ?? 0) : 0;
  if (sends >= env.LOGIN_OTP_MAX_SENDS_PER_HOUR) throw new HttpError(429, 'Too many OTP requests. Try again later.', 'OTP_RATE_LIMIT');
  const otp = String(Math.floor(100000 + Math.random() * 900000));
  (account as any).loginOtpHash = await bcrypt.hash(otp, 11);
  (account as any).loginOtpExpiresAt = new Date(now.getTime() + env.LOGIN_OTP_TTL_MINUTES * 60_000);
  (account as any).loginOtpAttempts = 0;
  (account as any).loginOtpLastSentAt = now;
  (account as any).loginOtpWindowStart = inWindow ? windowStart : now;
  (account as any).loginOtpSends = sends + 1;
  await account.save();
  res.json({ ok: true, expiresInSeconds: env.LOGIN_OTP_TTL_MINUTES * 60, resendInSeconds: env.LOGIN_OTP_RESEND_SECONDS, developmentOtp: isProd ? undefined : otp });
}));

router.post('/:role/verify-otp', authLimiter, asyncHandler(async (req, res) => {
  const role = z.enum(['customer', 'rider']).parse(req.params.role);
  const body = otpVerifySchema.parse(req.body);
  const Model = role === 'customer' ? UserModel : RiderModel;
  const account = await Model.findOne({ mobile: normalizeMobile(body.mobile) }).select('+loginOtpHash +loginOtpExpiresAt +loginOtpAttempts');
  if (!account || !(account as any).loginOtpHash || !(account as any).loginOtpExpiresAt || (account as any).loginOtpExpiresAt < new Date()) throw HttpError.unauthorized('OTP expired. Request a new OTP.');
  if ((account as any).loginOtpAttempts >= env.LOGIN_OTP_MAX_ATTEMPTS) throw HttpError.unauthorized('Too many incorrect attempts. Request a new OTP.');
  if (!(await bcrypt.compare(body.otp, (account as any).loginOtpHash))) { (account as any).loginOtpAttempts += 1; await account.save(); throw HttpError.unauthorized('Incorrect OTP.'); }
  (account as any).loginOtpHash = null; (account as any).loginOtpExpiresAt = null; (account as any).loginOtpAttempts = 0; (account as any).lastLoginAt = new Date(); await account.save();
  res.json(loginPayload(role, account));
}));

router.post(
  '/customer/register',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(2, 'Enter your name').max(80),
        mobile: z.string().min(10),
        password: passwordSchema,
      })
      .parse(req.body);

    const mobile = normalizeMobile(body.mobile);
    const exists = await UserModel.exists({ mobile });
    if (exists) {
      throw HttpError.conflict(
        'An account with this mobile number already exists. Sign in instead.',
        'MOBILE_EXISTS',
      );
    }

    const passwordHash = await bcrypt.hash(body.password, 11);
    const user = await UserModel.create({
      name: body.name,
      mobile,
      passwordHash,
      lastLoginAt: new Date(),
    });

    const token = signAccessToken({ sub: String(user._id), role: 'customer' });
    res.status(201).json({
      token,
      role: 'customer',
      user: {
        id: String(user._id),
        name: user.name,
        mobile: user.mobile,
        photoUrl: user.photoUrl ?? null,
      },
    });
  }),
);

router.post(
  '/customer/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body);
    const mobile = normalizeMobile(body.mobile);
    const user = await UserModel.findOne({ mobile }).select('+passwordHash');
    if (!user || !(await bcrypt.compare(body.password, user.passwordHash))) {
      throw HttpError.unauthorized('Invalid mobile number or password');
    }
    if (user.isBlocked) {
      throw HttpError.forbidden('This account is blocked. Please contact support.');
    }
    user.lastLoginAt = new Date();
    await user.save();

    res.json({
      token: signAccessToken({ sub: String(user._id), role: 'customer' }),
      role: 'customer',
      user: {
        id: String(user._id),
        name: user.name,
        mobile: user.mobile,
        photoUrl: user.photoUrl ?? null,
      },
    });
  }),
);

router.post(
  '/rider/register',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(2, 'Enter your name').max(80),
        mobile: z.string().min(10),
        password: passwordSchema,
        vehicle: z.object({
          type: z.enum(['bike', 'scooter']).default('bike'),
          make: z.string().trim().min(2, 'Enter the vehicle make').max(60),
          model: z.string().trim().min(1, 'Enter the vehicle model').max(60),
          registrationNumber: z
            .string()
            .trim()
            .min(4, 'Enter the registration number')
            .max(16)
            .transform((v) => v.toUpperCase().replace(/\s+/g, '')),
          color: z.string().trim().max(30).optional(),
          year: z.coerce.number().int().min(1980).max(2100).optional(),
        }),
      })
      .parse(req.body);

    const mobile = normalizeMobile(body.mobile);
    const [mobileExists, vehicleExists] = await Promise.all([
      RiderModel.exists({ mobile }),
      VehicleModel.exists({ registrationNumber: body.vehicle.registrationNumber }),
    ]);
    if (mobileExists) {
      throw HttpError.conflict(
        'A rider account with this mobile number already exists.',
        'MOBILE_EXISTS',
      );
    }
    if (vehicleExists) {
      throw HttpError.conflict(
        'This vehicle registration number is already registered.',
        'VEHICLE_EXISTS',
      );
    }

    const passwordHash = await bcrypt.hash(body.password, 11);
    const rider = await RiderModel.create({
      name: body.name,
      mobile,
      passwordHash,
      status: 'pending',
      lastLoginAt: new Date(),
    });

    try {
      await VehicleModel.create({
        rider: rider._id,
        type: body.vehicle.type,
        make: body.vehicle.make,
        model: body.vehicle.model,
        registrationNumber: body.vehicle.registrationNumber,
        color: body.vehicle.color || null,
        year: body.vehicle.year || null,
      });
    } catch (error) {
      await RiderModel.deleteOne({ _id: rider._id });
      throw error;
    }

    res.status(201).json({
      token: signAccessToken({ sub: String(rider._id), role: 'rider' }),
      role: 'rider',
      user: {
        id: String(rider._id),
        name: rider.name,
        mobile: rider.mobile,
        photoUrl: rider.photoUrl ?? null,
        status: rider.status,
        isOnline: false,
        rating: rider.rating,
        totalRides: rider.totalRides,
        needsApproval: true,
      },
    });
  }),
);

router.post(
  '/rider/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body);
    const mobile = normalizeMobile(body.mobile);
    const rider = await RiderModel.findOne({ mobile }).select('+passwordHash');
    if (!rider || !(await bcrypt.compare(body.password, rider.passwordHash))) {
      throw HttpError.unauthorized('Invalid mobile number or password');
    }
    rider.lastLoginAt = new Date();
    await rider.save();

    res.json({
      token: signAccessToken({ sub: String(rider._id), role: 'rider' }),
      role: 'rider',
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
    });
  }),
);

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
