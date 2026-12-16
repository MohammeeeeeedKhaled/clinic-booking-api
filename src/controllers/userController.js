const crypto = require('crypto');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const User = require('../models/userModel');
const generateToken = require('../utils/generateToken');
const sendEmail = require('../utils/email');

/**
 * @desc    Helper to generate a 6-digit numeric OTP and its SHA-256 hash
 */
const generateOTP = () => {
    const plainCode = Math.floor(100000 + Math.random() * 900000).toString();
    const hashedCode = crypto.createHash('sha256').update(plainCode).digest('hex');
    return { plainCode, hashedCode };
};

/**
 * @desc    Get logged-in user profile
 * @route   GET /api/users/profile
 * @access  Private (Requires JWT via protect middleware)
 */
// This function is fully synchronous because the `protect` middleware 
// has already fetched the user from the DB and attached it to `req.user`. 
// Therefore, we do not need `async/await` nor `catchAsync` here.
const getUserProfile = (req, res) => {
  // The user document is already attached to 'req.user', we directly respond with it.
  res.status(200).json({
    status: 'success',
    data: {
      user: req.user,
    },
  });
};

/**
 * @desc    Register a new user & send 6-digit email verification OTP
 * @route   POST /api/users/register
 * @access  Public
 */
const registerUser = catchAsync(async (req, res, next) => {
    const { name, email, password, role, phone } = req.body;

    // 1. Check if user already exists
    const userExists = await User.findOne({ email });
    if (userExists) {
        return next(new AppError('User already exists with this email', 400));
    }

    // 2. Generate 6-digit verification OTP
    const { plainCode, hashedCode } = generateOTP();

    // 3. Create unverified user in DB
    const user = await User.create({
        name,
        email,
        password,
        role,
        phone,
        isVerified: false,
        emailVerificationCode: hashedCode,
        emailVerificationExpires: Date.now() + 10 * 60 * 1000, // 10 minutes
    });

    // 4. Send OTP via email (rollback user creation if email fails)
    const message = `Hi ${user.name},\nWelcome to Clinic Booking! Your email verification code is:\n\n${plainCode}\n\nThis code is valid for 10 minutes.`;

    try {
        await sendEmail({
            email: user.email,
            subject: 'Verify Your Email Address (Valid for 10 min)',
            message,
        });

        res.status(201).json({
            status: 'success',
            message: 'Verification code sent to your email. Please verify your account.',
        });
    } catch (err) {
        await User.findByIdAndDelete(user._id);
        return next(new AppError('There was an error sending the verification email. Try again!', 500));
    }
});

/**
 * @desc    Verify email using 6-digit OTP and issue JWT token
 * @route   POST /api/users/verify-email
 * @access  Public
 */
const verifyEmail = catchAsync(async (req, res, next) => {
    const { email, verificationCode } = req.body;

    const hashedCode = crypto
        .createHash('sha256')
        .update(verificationCode)
        .digest('hex');

    const user = await User.findOne({
        email,
        emailVerificationCode: hashedCode,
        emailVerificationExpires: { $gt: Date.now() },
    });

    if (!user) {
        return next(new AppError('Verification code is invalid or has expired', 400));
    }

    user.isVerified = true;
    user.emailVerificationCode = undefined;
    user.emailVerificationExpires = undefined;
    await user.save({ validateBeforeSave: false });

    res.status(200).json({
        status: 'success',
        data: {
            _id: user._id,
            name: user.name,
            email: user.email,
            role: user.role,
            token: generateToken({ id: user._id }),
        },
    });
});

/**
 * @desc    Authenticate verified user & get token
 * @route   POST /api/users/login
 * @access  Public
 */
const loginUser = catchAsync(async (req, res, next) => {
    const { email, password } = req.body;

    const user = await User.findOne({ email }).select('+password');

    if (!user || !(await user.matchedPassword(password))) {
        return next(new AppError('Invalid email or password', 401));
    }

    // Prevent login if email has not been verified yet
    if (!user.isVerified) {
        return next(new AppError('Please verify your email address before logging in', 401));
    }

    res.status(200).json({
        status: 'success',
        data: {
            _id: user._id,
            name: user.name,
            email: user.email,
            role: user.role,
            token: generateToken({ id: user._id }),
        },
    });
});

/**
 * @desc    Step 1: Generate 6-digit password reset OTP and send via email
 * @route   POST /api/users/forgot-password
 * @access  Public
 */
const forgotPassword = catchAsync(async (req, res, next) => {
    // 1. Get user by email
    const user = await User.findOne({ email: req.body.email });
    if (!user) {
        return next(new AppError(`There is no user with that email ${req.body.email}`, 404));
    }

    // 2. Generate hashed 6-digit reset code & save to DB
    const { plainCode, hashedCode } = generateOTP();
    user.passwordResetCode = hashedCode;
    user.passwordResetExpires = Date.now() + 10 * 60 * 1000; // 10 min
    user.passwordResetVerified = false;
    await user.save({ validateBeforeSave: false });

    // 3. Send the reset code via email
    const message = `Hi ${user.name},\nWe received a request to reset the password on your Clinic Booking Account.\n\n${plainCode}\n\nEnter this code to complete the reset (valid for 10 minutes).`;

    try {
        await sendEmail({
            email: user.email,
            subject: 'Your password reset code (valid for 10 min)',
            message,
        });

        res.status(200).json({
            status: 'success',
            message: 'Reset code sent to email',
        });
    } catch (err) {
        user.passwordResetCode = undefined;
        user.passwordResetExpires = undefined;
        user.passwordResetVerified = undefined;
        await user.save({ validateBeforeSave: false });

        return next(new AppError('There is an error in sending email', 500));
    }
});

/**
 * @desc    Step 2: Verify the 6-digit reset OTP entered by user
 * @route   POST /api/users/verify-reset-code
 * @access  Public
 */
const verifyPassResetCode = catchAsync(async (req, res, next) => {
    // 1. Hash incoming resetCode and find matching active user
    const hashedResetCode = crypto
        .createHash('sha256')
        .update(req.body.resetCode)
        .digest('hex');

    const user = await User.findOne({
        passwordResetCode: hashedResetCode,
        passwordResetExpires: { $gt: Date.now() },
    });

    if (!user) {
        return next(new AppError('Reset code invalid or expired', 400));
    }

    // 2. Mark reset code as verified so user can proceed to set a new password
    user.passwordResetVerified = true;
    await user.save({ validateBeforeSave: false });

    res.status(200).json({
        status: 'success',
        message: 'Reset code verified successfully',
    });
});

/**
 * @desc    Step 3: Set new password after OTP verification & issue fresh JWT
 * @route   PATCH /api/users/reset-password
 * @access  Public
 */
const resetPassword = catchAsync(async (req, res, next) => {
    // 1. Find user by email
    const user = await User.findOne({ email: req.body.email });
    if (!user) {
        return next(new AppError(`There is no user with email ${req.body.email}`, 404));
    }

    // 2. Ensure the reset OTP was verified first
    if (!user.passwordResetVerified) {
        return next(new AppError('Reset code not verified', 400));
    }

    // 3. Update password & clear reset fields
    user.password = req.body.newPassword;
    user.passwordResetCode = undefined;
    user.passwordResetExpires = undefined;
    user.passwordResetVerified = undefined;
    user.passwordChangedAt = Date.now() - 1000;
    await user.save();

    // 4. Issue fresh JWT token
    res.status(200).json({
        status: 'success',
        data: {
            _id: user._id,
            name: user.name,
            email: user.email,
            role: user.role,
            token: generateToken({ id: user._id }),
        },
    });
});

module.exports = {
    registerUser,
    verifyEmail,
    loginUser,
    getUserProfile,
    forgotPassword,
    verifyPassResetCode,
    resetPassword,
};