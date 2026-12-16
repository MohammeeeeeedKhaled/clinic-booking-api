const express = require('express');
const {
    registerValidator,
    verifyEmailValidator,
    loginValidator,
    forgotPasswordValidator,
    verifyResetCodeValidator,
    resetPasswordValidator,
} = require('../validators/authValidator');
const {
    registerUser,
    verifyEmail,
    loginUser,
    getUserProfile,
    forgotPassword,
    verifyPassResetCode,
    resetPassword,
} = require('../controllers/userController');

// Import authentication middleware
const { protect } = require('../middlewares/authMiddleware');

const router = express.Router();

// Authentication & Email Verification Routes
router.post('/register', registerValidator, registerUser);
router.post('/verify-email', verifyEmailValidator, verifyEmail);
router.post('/login', loginValidator, loginUser);

// Password Recovery Flow (3-Step OTP)
router.post('/forgot-password', forgotPasswordValidator, forgotPassword);
router.post('/verify-reset-code', verifyResetCodeValidator, verifyPassResetCode);
router.patch('/reset-password', resetPasswordValidator, resetPassword);

// Protected routes (Requires valid Bearer token)
// Control flow: Request -> protect middleware -> getUserProfile controller
router.get('/profile', protect, getUserProfile);

module.exports = router;