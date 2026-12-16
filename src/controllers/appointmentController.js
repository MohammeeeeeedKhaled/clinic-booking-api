const Appointment = require('../models/appointmentModel');
const Doctor = require('../models/doctorModel');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');
const sendEmail = require('../utils/email');

/**
 * @desc    Helper to format Date object into readable YYYY-MM-DD string
 */
const formatDate = (date) => new Date(date).toISOString().split('T')[0];

/**
 * @desc    Book a new appointment with validation checks & send confirmation emails
 * @route   POST /api/appointments
 * @access  Private (Patients only)
 */
const bookAppointment = catchAsync(async (req, res, next) => {
    const { doctorId, date, timeSlot } = req.body;
    const patientId = req.user._id;

    // 1. Verify doctor existence & populate user details for email notification
    const doctor = await Doctor.findById(doctorId).populate('user', 'name email');
    if (!doctor) {
        return next(new AppError('Doctor not found with this ID.', 404));
    }

    // 2. Validate requested day against doctor available days
    const appointmentDate = new Date(date);
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const requestedDay = dayNames[appointmentDate.getUTCDay()];

    if (!doctor.availableDays.includes(requestedDay)) {
        return next(
            new AppError(`Doctor is not available on ${requestedDay}. Available days: ${doctor.availableDays.join(', ')}`, 400)
        );
    }

    // 3. Validate time slot within operating hours
    if (
        timeSlot < doctor.workingHours.start ||
        timeSlot >= doctor.workingHours.end
    ) {
        return next(
            new AppError(`Time slot must be between ${doctor.workingHours.start} and ${doctor.workingHours.end}.`, 400)
        );
    }

    // 4. Application-level check: ensure no active conflicting booking exists
    const existingAppointment = await Appointment.findOne({
        doctor: doctorId,
        date: appointmentDate,
        timeSlot,
        status: { $ne: 'cancelled' },
    });

    if (existingAppointment) {
        return next(new AppError('This time slot is already booked for this doctor.', 400));
    }

    // 4.5. Ensure the PATIENT does not already have an active appointment at this date and time
    const existingPatientAppointment = await Appointment.findOne({
        patient: patientId,
        date: appointmentDate,
        timeSlot,
        status: { $ne: 'cancelled' },
    });

    if (existingPatientAppointment) {
        return next(
            new AppError('You already have another active appointment scheduled at this time.', 400)
        );
    }

    // 5. Create new appointment record
    const newAppointment = await Appointment.create({
        doctor: doctorId,
        patient: patientId,
        date: appointmentDate,
        timeSlot,
    });

// 6. Send booking confirmation emails concurrently (non-blocking)
    const readableDate = formatDate(appointmentDate);
    const rawDoctorName = doctor.user?.name || 'Doctor';
    const doctorTitle = /^dr\.?\s/i.test(rawDoctorName) ? rawDoctorName : `Dr. ${rawDoctorName}`;

    try {
        await Promise.all([
            sendEmail({
                email: req.user.email,
                subject: 'Appointment Booking Confirmation - Clinic Booking',
                message: `Hi ${req.user.name},\n\nYour appointment has been booked successfully!\n• Doctor: ${doctorTitle}\n• Date: ${readableDate} (${requestedDay})\n• Time: ${timeSlot}\n\nThank you for choosing Clinic Booking.`,
            }),
            doctor.user?.email
                ? sendEmail({
                      email: doctor.user.email,
                      subject: 'New Appointment Scheduled - Clinic Booking',
                      message: `Hi ${doctorTitle},\n\nYou have a new appointment scheduled:\n• Patient: ${req.user.name}\n• Date: ${readableDate} (${requestedDay})\n• Time: ${timeSlot}`,
                  })
                : Promise.resolve(),
        ]);
    } catch (err) {
        console.error('Booking notification email failed:', err.message);
    }

    res.status(201).json({
        status: 'success',
        data: {
            appointment: newAppointment,
        },
    });
});


/**
 * @desc    Get appointments for the current logged-in user (doctor or patient)
 * @route   GET /api/appointments/my-appointments
 * @access  Private
 */
const getMyAppointments = catchAsync(async (req, res, next) => {
    let filter = {};

    // 1. Determine filter based on user role
    if (req.user.role === 'patient') {
        filter.patient = req.user._id;
    } else if (req.user.role === 'doctor') {
        const doctorProfile = await Doctor.findOne({ user: req.user._id });

        // 2. Handle missing doctor profile using AppError
        if (!doctorProfile) {
            return next(new AppError('Doctor profile not found.', 404));
        }
        filter.doctor = doctorProfile._id;
    }

    // 3. Fetch and populate appointments
    const appointments = await Appointment.find(filter)
        .populate({
            path: 'doctor',
            populate: { path: 'user', select: 'name email phone' },
        })
        .populate('patient', 'name email phone')
        .sort({ date: 1, timeSlot: 1 });

    // 4. Send successful response
    res.status(200).json({
        status: 'success',
        results: appointments.length,
        data: {
            appointments,
        },
    });
});

/**
 * @desc    Cancel an appointment & notify both parties via email
 * @route   PATCH /api/appointments/:id/cancel
 * @access  Private
 */
const cancelAppointment = catchAsync(async (req, res, next) => {
    // 1. Find the appointment by ID and populate patient & doctor details
    const appointment = await Appointment.findById(req.params.id)
        .populate('patient', 'name email')
        .populate({
            path: 'doctor',
            populate: { path: 'user', select: 'name email' },
        });

    if (!appointment) {
        return next(new AppError('Appointment not found.', 404));
    }

    // 2. Authorization checks
    const isPatient = appointment.patient._id.toString() === req.user._id.toString();

    let isDoctor = false;
    if (req.user.role === 'doctor') {
        const doctorProfile = await Doctor.findOne({ user: req.user._id });
        if (doctorProfile && appointment.doctor._id.toString() === doctorProfile._id.toString()) {
            isDoctor = true;
        }
    }

    // If not patient, not the assigned doctor, and not an admin -> Forbidden
    if (!isPatient && !isDoctor && req.user.role !== 'admin') {
        return next(new AppError('You are not authorized to cancel this appointment.', 403));
    }

    // 3. Update status and save
    appointment.status = 'cancelled';
    await appointment.save();

    // 4. Send cancellation notifications concurrently (non-blocking)
    const readableDate = formatDate(appointment.date);
    const rawDoctorName = appointment.doctor?.user?.name || 'Doctor';
    const doctorTitle = /^dr\.?\s/i.test(rawDoctorName) ? rawDoctorName : `Dr. ${rawDoctorName}`;
    const patientName = appointment.patient?.name || 'Patient';

    try {
        await Promise.all([
            appointment.patient?.email
                ? sendEmail({
                      email: appointment.patient.email,
                      subject: 'Appointment Cancelled - Clinic Booking',
                      message: `Hi ${patientName},\n\nYour appointment with ${doctorTitle} scheduled on ${readableDate} at ${appointment.timeSlot} has been cancelled.`,
                  })
                : Promise.resolve(),
            appointment.doctor?.user?.email
                ? sendEmail({
                      email: appointment.doctor.user.email,
                      subject: 'Appointment Cancelled - Clinic Booking',
                      message: `Hi ${doctorTitle},\n\nThe appointment with patient ${patientName} scheduled on ${readableDate} at ${appointment.timeSlot} has been cancelled.`,
                  })
                : Promise.resolve(),
        ]);
    } catch (err) {
        console.error('Cancellation notification email failed:', err.message);
    }

    // 5. Send response
    res.status(200).json({
        status: 'success',
        message: 'Appointment cancelled successfully.',
        data: {
            appointment,
        },
    });
});

/**
 * @desc    Mark an appointment as completed, attach clinical notes & email patient summary
 * @route   PATCH /api/appointments/:id/complete
 * @access  Private (Doctor)
 */
const completeAppointment = catchAsync(async (req, res, next) => {
    const { diagnosis, prescription } = req.body;

    // 1. Retrieve the doctor profile linked to the authenticated user
    const doctorProfile = await Doctor.findOne({ user: req.user._id });
    if (!doctorProfile) {
        return next(new AppError('Only registered doctors can complete appointments.', 403));
    }

    // 2. Find the appointment by ID & populate patient info
    const appointment = await Appointment.findById(req.params.id).populate('patient', 'name email');
    if (!appointment) {
        return next(new AppError('Appointment not found.', 404));
    }

    // 3. Authorization check: ensure this appointment belongs to the calling doctor
    if (appointment.doctor.toString() !== doctorProfile._id.toString()) {
        return next(new AppError('You are not authorized to complete this appointment.', 403));
    }

    // 4. State validation: appointment must not be cancelled or already completed
    if (appointment.status === 'cancelled') {
        return next(new AppError('Cannot complete a cancelled appointment.', 400));
    }

    if (appointment.status === 'completed') {
        return next(new AppError('Appointment is already completed.', 400));
    }

    // 5. Update appointment status and clinical records
    appointment.status = 'completed';
    if (diagnosis) appointment.diagnosis = diagnosis;
    if (prescription) appointment.prescription = prescription;

    await appointment.save();

    // 6. Email visit summary & review invitation to patient (non-blocking)
    if (appointment.patient?.email) {
        const readableDate = formatDate(appointment.date);
        const clinicalNotes = [
            diagnosis ? `• Diagnosis: ${diagnosis}` : null,
            prescription ? `• Prescription: ${prescription}` : null,
        ]
            .filter(Boolean)
            .join('\n');

        try {
            await sendEmail({
                email: appointment.patient.email,
                subject: 'Visit Summary & Feedback - Clinic Booking',
                message: `Hi ${appointment.patient.name},\n\nThank you for visiting Dr. ${req.user.name} on ${readableDate}.\n${
                    clinicalNotes ? `\nClinical Notes:\n${clinicalNotes}\n` : ''
                }\nWe would appreciate it if you could rate your experience and leave a review for Dr. ${req.user.name} in the app!`,
            });
        } catch (err) {
            console.error('Completion notification email failed:', err.message);
        }
    }

    // 7. Send successful response
    res.status(200).json({
        status: 'success',
        message: 'Appointment completed successfully.',
        data: {
            appointment,
        },
    });
});

module.exports = {
    bookAppointment,
    getMyAppointments,
    cancelAppointment,
    completeAppointment,
};