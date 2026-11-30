import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { AdminModel } from '../models/Admin.js';
import { RiderModel, type RiderDocument } from '../models/Rider.js';
import { UserModel, type UserDocument } from '../models/User.js';
import { VehicleModel } from '../models/Vehicle.js';
import { RiderDocumentModel } from '../models/RiderDocument.js';
import { authenticate } from '../middleware/auth.js';
import { authLimiter } from '../middleware/rateLimit.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { HttpError } from '../utils/httpError.js';
import { normalizeMobile } from '../utils/phone.js';
import { signAccessToken } from '../utils/jwt.js';
import { isDemoOtpMode } from '../config/env.js';
import { issueLoginOtp, verifyLoginOtp } from '../services/loginOtpService.js';
import { assertOtpAccountEligible } from '../services/otpAccountPolicy.js';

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

function loginPayload(role: 'customer', account: UserDocument | null): object;
function loginPayload(role: 'rider', account: RiderDocument | null): object;
function loginPayload(
  role: 'customer' | 'rider',
  account: UserDocument | RiderDocument | null,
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
  if (!('status' in account)) throw HttpError.unauthorized('Rider account not found');
  const rider = account;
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

async function findOtpAccount(role: 'customer' | 'rider', mobile: string) {
  const customer = role === 'customer' ? await UserModel.findOne({ mobile }) : null;
  const rider = role === 'rider' ? await RiderModel.findOne({ mobile }) : null;
  if (customer?.isBlocked) {
    throw HttpError.forbidden('This account is blocked. Please contact support.');
  }
  const account = customer ?? rider;
  return {
    customer,
    rider,
    accountId: account
      ? `account:${role}:${String(account._id)}`
      : `registration:${role}:${mobile}`,
  };
}

router.post('/:role/request-otp', authLimiter, asyncHandler(async (req, res) => {
  if (!isDemoOtpMode) {
    throw HttpError.unavailable('Demo OTP mode is disabled for this environment.');
  }

  const role = z.enum(['customer', 'rider']).parse(req.params.role);
  const body = otpRequestSchema.parse(req.body);
  const mobile = normalizeMobile(body.mobile);
  const account = await findOtpAccount(role, mobile);
  const accountExists = Boolean(account.customer || account.rider);
  assertOtpAccountEligible(body.intent, accountExists);

  const challenge = await issueLoginOtp({
    accountId: account.accountId,
    identifier: mobile,
    intent: body.intent,
  });

  res.json({
    registrationRequired: !accountExists,
    ...challenge,
  });
}));

router.post('/:role/verify-otp', authLimiter, asyncHandler(async (req, res) => {
  if (!isDemoOtpMode) {
    throw HttpError.unavailable('Demo OTP mode is disabled for this environment.');
  }

  const role = z.enum(['customer', 'rider']).parse(req.params.role);
  const body = otpVerifySchema.parse(req.body);
  const mobile = normalizeMobile(body.mobile);
  const account = await findOtpAccount(role, mobile);
  let customer = account.customer;
  let rider = account.rider;
  if (!customer && !rider && body.intent !== 'registration') {
    throw HttpError.notFound('No account found for this mobile number.');
  }

  if (!customer && !rider) {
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

  await verifyLoginOtp({
    accountId: account.accountId,
    identifier: mobile,
    requestId: body.requestId,
    intent: body.intent,
    code: body.otp,
  });

  const now = new Date();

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
