const nodemailer = require('nodemailer');

/**
 * @desc    Sends an email using Nodemailer transporter configured via environment variables
 * @param   {Object} options - { email, subject, message, html }
 */
    // 1. Create a transporter (connection to the SMTP mail service like Mailtrap or Brevo)
    const transporter = nodemailer.createTransport({
        host: process.env.EMAIL_HOST,
        port: process.env.EMAIL_PORT,
        auth: {
            user: process.env.EMAIL_USERNAME,
            pass: process.env.EMAIL_PASSWORD,
        },
    });
const sendEmail = async (options) => {

    // 2. Define the email options (sender, recipient, subject, body)
    const mailOptions = {
        from: process.env.EMAIL_FROM || 'Clinic Booking <noreply@clinic.com>',
        to: options.email,
        subject: options.subject,
        text: options.message,
    };

    // 3. Actually send the email
    await transporter.sendMail(mailOptions);
};

module.exports = sendEmail;