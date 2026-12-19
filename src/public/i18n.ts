import type { LocaleMap, PublicLang } from './types';

export function pickLocale(map: LocaleMap | undefined | null, lang: PublicLang, fallback = ''): string {
  if (!map || typeof map !== 'object') return fallback;
  const direct = map[lang]?.trim();
  if (direct) return direct;
  const en = map.en?.trim();
  if (en) return en;
  const first = Object.values(map).find((v) => typeof v === 'string' && v.trim());
  return first ? first.trim() : fallback;
}

export function containsSensitivePii(text: string): boolean {
  if (!text) return false;
  const cnicRegex = /\b[0-9]{5}-[0-9]{7}-[0-9]\b/;
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
  const intlPhoneRegex = /(?:\+|00)\d(?:[\s().-]*\d){7,14}/;
  const localPhoneRegex = /(?<!\d)(?:\(?\d{2,4}\)?[\s.-]+){1,2}\d{3,4}(?:[\s.-]+\d{3,4})?(?!\d)/;
  const rawDigitsPhoneRegex = /(?<!\d)0?\d{9,14}(?!\d)/;
  return (
    cnicRegex.test(text) ||
    emailRegex.test(text) ||
    intlPhoneRegex.test(text) ||
    localPhoneRegex.test(text) ||
    rawDigitsPhoneRegex.test(text)
  );
}

export const PUBLIC_DICT = {
  en: {
    brandTitle: 'QMS Public Services',
    brandSubtitle: 'Live Queue Tracking & Citizen Feedback',
    homeNav: 'Home',
    langSwitch: 'اردو',
    privacyFooter: 'Anonymous public service portal · Zero personal information collected or exposed.',
    notConfiguredTitle: 'Service Configuration Pending',
    notConfiguredBody: 'Public queue and feedback endpoints are not configured for this environment yet.',

    // Home
    homeEyebrow: 'PUBLIC SELF-SERVICE',
    homeHeading: 'How can we help you today?',
    homeSubheading: 'Check your live queue status from a printed receipt or share feedback about your branch visit.',
    homeTrackTitle: 'Queue Tracking',
    homeTrackDesc: 'Scan your printed receipt QR code for direct tracking, or look up your live turn manually by queue number and branch.',
    homeTrackCta: 'Open Queue Tracking',
    homeFeedbackTitle: 'Give Feedback',
    homeFeedbackDesc: 'Select any registered branch and share your service experience in English or Urdu. Entering a queue number is completely optional.',
    homeFeedbackCta: 'Start Feedback Form',
    homePrivacyNote: 'No account or personal details required. Your CNIC, phone number, and name are never requested.',

    // Queue Tracking
    trackEyebrow: 'LIVE QUEUE TRACKING',
    trackTitle: 'Manual Queue Lookup',
    trackSubtitle: 'Scan the QR code on your printed receipt to open your ticket directly, or enter your queue number below.',
    manualTicketLabel: 'Ticket / Queue Number',
    manualTicketPlaceholder: 'e.g. A-108',
    manualBranchLabel: 'Select Branch',
    manualBranchPlaceholder: 'Choose your branch…',
    manualLookupBtn: 'Find Ticket Status',
    manualValidationBranch: 'Please select a branch before searching.',
    manualValidationTicket: 'Please enter a valid ticket or queue number (letters, numbers, spaces, or hyphens).',
    manualNotFoundTitle: 'Ticket Not Found',
    manualNotFoundDefault: 'No matching ticket was found for the selected branch today. Please verify your ticket number and branch.',
    useTokenToggle: 'Have a receipt tracking token instead?',
    useManualToggle: 'Back to queue number lookup',
    tokenLabel: 'Receipt Tracking Token',
    tokenPlaceholder: 'Paste opaque tracking token from receipt',
    trackBtn: 'Check Status',
    changeTokenBtn: 'Look Up Another Ticket',
    yourTicket: 'YOUR TICKET NUMBER',
    branchLabel: 'Branch',
    departmentLabel: 'Department',
    currentlyServing: 'Currently Serving',
    ticketsAhead: 'Tickets Ahead',
    ticketsBehind: 'Tickets After You',
    yourPlace: 'Your Place in the Queue',
    beforeYou: 'Before you',
    afterYou: 'After you',
    noneBefore: 'No one is ahead of you.',
    noneAfter: 'No one is waiting after you yet.',
    queuePosition: 'Queue Position',
    estWait: 'Estimated Wait',
    upcomingNumbers: 'Upcoming Queue Numbers',
    noUpcoming: 'No additional waiting tickets ahead in this queue.',
    yourTurnBadge: 'Your Ticket',
    mins: 'min',
    atCounter: 'Proceed to Counter',
    counterPrefix: 'Counter',
    liveUpdating: 'Live updates active (every 8s)',
    pausedHidden: 'Updates paused while tab inactive',
    connectionRetrying: 'Connection is slow or lost. Showing the last update and retrying…',
    offlineBanner: 'You are offline. The page will update when your connection returns.',
    finalStateNotice: 'Final ticket status reached',
    refreshNow: 'Refresh',
    lastRefreshed: 'Checked',
    lastUpdatedLabel: 'Last updated',
    invalidTokenTitle: 'Tracking Token Not Found or Expired',
    invalidTokenDefault: 'This receipt QR code or tracking token is invalid, expired, or has been revoked. Please check your receipt or ask the branch reception.',
    giveFeedbackCta: 'Give Feedback for This Branch',

    // Ticket statuses
    statusWaiting: 'Waiting in Queue',
    statusCalled: 'Called — Proceed to Counter',
    statusServing: 'Now Serving at Counter',
    statusHeld: 'On Hold',
    statusCompleted: 'Service Completed',
    statusSkipped: 'Skipped / Missed Call',
    statusCancelled: 'Cancelled',
    statusCleared: 'Queue Closed',
    statusUnknown: 'Status Updating',

    // Feedback
    feedbackEyebrow: 'CITIZEN FEEDBACK',
    feedbackHeading: 'Share Your Service Experience',
    feedbackSubheading: 'Select the branch you visited. Your response is anonymous and helps improve service quality.',
    branchSelectLabel: 'Select Branch',
    branchSelectPlaceholder: 'Choose an active branch…',
    loadingBranches: 'Loading active branches…',
    noBranchesError: 'No active branches are available right now. Please try again shortly.',
    queueNumberLabel: 'Queue / Ticket Number',
    optionalBadge: 'Optional',
    queueNumberPlaceholder: 'e.g. A-108 (leave blank if you do not have one)',
    queueNumberHint: 'Optional — enter your ticket number to link feedback to your visit, or leave empty to submit anonymously.',
    verifyBtn: 'Verify',
    verifyingBtn: 'Verifying…',
    clearQueueBtn: 'Clear queue number',
    queueVerifiedPrefix: 'Verified',
    loadingQuestionnaire: 'Loading branch feedback questionnaire…',
    requiredTag: 'Required',
    optionalTag: 'Optional',
    piiWarning: 'Please remove phone numbers, CNIC, or email addresses before submitting.',
    submitFeedbackBtn: 'Submit Feedback',
    submittingBtn: 'Submitting…',
    validationRequiredPrefix: 'Please answer all required questions before submitting.',
    validationBranchRequired: 'Please select an active branch first.',
    validationQueueInvalid: 'Please correct the queue number or clear it to submit without a queue number.',
    validationEmptyForm: 'Please complete at least one question before submitting.',
    yesDefault: 'Yes',
    noDefault: 'No',
    emojiLabels: ['Very Poor', 'Poor', 'Fair', 'Good', 'Excellent'],
    starLabels: ['1 / 5', '2 / 5', '3 / 5', '4 / 5', '5 / 5'],

    // Confirmation
    confirmTitle: 'Feedback Submitted',
    confirmReference: 'Confirmation Reference',
    confirmBranch: 'Branch',
    confirmQueue: 'Queue Number',
    confirmNoQueue: 'Submitted without queue number',
    confirmTime: 'Submitted At',
    backHomeBtn: 'Back to Public Home',
    submitAnotherBtn: 'Submit Another Response',

    // Not found
    notFoundTitle: 'Page Not Found',
    notFoundBody: 'The public service page you requested does not exist.',
  },
  ur: {
    brandTitle: 'کیو ایم ایس عوامی خدمات',
    brandSubtitle: 'لائیو قطار ٹریکنگ اور شہری رائے',
    homeNav: 'ہوم',
    langSwitch: 'English',
    privacyFooter: 'بے نام عوامی سروس پورٹل · کوئی ذاتی معلومات محفوظ یا ظاہر نہیں کی جاتیں۔',
    notConfiguredTitle: 'سروس کی ترتیب مکمل نہیں ہے',
    notConfiguredBody: 'اس ماحول کے لیے عوامی قطار اور رائے کے روابط ابھی ترتیب نہیں دیے گئے۔',

    // Home
    homeEyebrow: 'عوامی خود کار خدمت',
    homeHeading: 'آج ہم آپ کی کیا مدد کر سکتے ہیں؟',
    homeSubheading: 'اپنی پرنٹ شدہ رسید سے لائیو قطار کی صورتحال دیکھیں یا برانچ کے دورے کے بارے میں اپنی رائے دیں۔',
    homeTrackTitle: 'قطار ٹریکنگ',
    homeTrackDesc: 'اپنی پرنٹ شدہ رسید کا کیو آر کوڈ اسکین کریں یا ٹکٹ نمبر اور برانچ درج کر کے اپنی باری، زیرِ خدمت نمبر اور آنے والے نمبرز دیکھیں۔',
    homeTrackCta: 'قطار ٹریکنگ کھولیں',
    homeFeedbackTitle: 'اپنی رائے دیں',
    homeFeedbackDesc: 'کسی بھی رجسٹرڈ برانچ کا انتخاب کریں اور انگریزی یا اردو میں اپنے تجربے کی رائے دیں۔ ٹکٹ نمبر درج کرنا اختیاری ہے۔',
    homeFeedbackCta: 'رائے کا فارم کھولیں',
    homePrivacyNote: 'کسی اکاؤنٹ یا ذاتی معلومات کی ضرورت نہیں۔ شناختی کارڈ، فون نمبر یا نام کبھی نہیں مانگا جاتا۔',

    // Queue Tracking
    trackEyebrow: 'لائیو قطار ٹریکنگ',
    trackTitle: 'ٹکٹ نمبر سے قطار دیکھیں',
    trackSubtitle: 'رسید پر موجود کیو آر کوڈ اسکین کر کے براہِ راست اپنا ٹکٹ کھولیں، یا نیچے اپنا ٹکٹ نمبر درج کریں۔',
    manualTicketLabel: 'ٹکٹ / قطار نمبر',
    manualTicketPlaceholder: 'مثال: A-108',
    manualBranchLabel: 'برانچ منتخب کریں',
    manualBranchPlaceholder: 'اپنی برانچ منتخب کریں…',
    manualLookupBtn: 'ٹکٹ کی صورتحال دیکھیں',
    manualValidationBranch: 'تلاش کرنے سے پہلے براہ کرم برانچ منتخب کریں۔',
    manualValidationTicket: 'براہ کرم درست ٹکٹ یا قطار نمبر درج کریں۔',
    manualNotFoundTitle: 'ٹکٹ دستیاب نہیں ہوا',
    manualNotFoundDefault: 'آج منتخب برانچ کے لیے اس نمبر کا کوئی ٹکٹ نہیں ملا۔ براہ کرم ٹکٹ نمبر اور برانچ چیک کریں۔',
    useTokenToggle: 'کیا آپ کے پاس رسید کا ٹریکنگ ٹوکن ہے؟',
    useManualToggle: 'ٹکٹ نمبر کی تلاش پر واپس جائیں',
    tokenLabel: 'رسید کا ٹریکنگ ٹوکن',
    tokenPlaceholder: 'رسید پر موجود ٹریکنگ ٹوکن درج کریں',
    trackBtn: 'صورتحال دیکھیں',
    changeTokenBtn: 'دوسرا ٹکٹ دیکھیں',
    yourTicket: 'آپ کا ٹکٹ نمبر',
    branchLabel: 'برانچ',
    departmentLabel: 'شعبہ',
    currentlyServing: 'اس وقت زیرِ خدمت',
    ticketsAhead: 'آپ سے آگے ٹکٹ',
    ticketsBehind: 'آپ کے بعد ٹکٹ',
    yourPlace: 'قطار میں آپ کی جگہ',
    beforeYou: 'آپ سے پہلے',
    afterYou: 'آپ کے بعد',
    noneBefore: 'آپ سے آگے کوئی نہیں ہے۔',
    noneAfter: 'ابھی آپ کے بعد کوئی منتظر نہیں۔',
    queuePosition: 'قطار میں نمبر',
    estWait: 'متوقع انتظار',
    upcomingNumbers: 'آنے والے قطار نمبرز',
    noUpcoming: 'اس قطار میں مزید منتظر ٹکٹ موجود نہیں ہیں۔',
    yourTurnBadge: 'آپ کا ٹکٹ',
    mins: 'منٹ',
    atCounter: 'کاؤنٹر پر تشریف لے جائیں',
    counterPrefix: 'کاؤنٹر',
    liveUpdating: 'خودکار لائیو اپ ڈیٹ جاری ہے (ہر 8 سیکنڈ)',
    pausedHidden: 'ٹیب غیر فعال ہونے پر اپ ڈیٹ عارضی طور پر رکا ہوا ہے',
    connectionRetrying: 'کنکشن سست یا منقطع ہے۔ آخری اپ ڈیٹ دکھائی جا رہی ہے، دوبارہ کوشش جاری ہے…',
    offlineBanner: 'آپ آف لائن ہیں۔ کنکشن بحال ہونے پر صفحہ خود اپ ڈیٹ ہو جائے گا۔',
    finalStateNotice: 'ٹکٹ کی حتمی صورتحال مکمل ہو چکی ہے',
    refreshNow: 'تازہ کریں',
    lastRefreshed: 'آخری جانچ',
    lastUpdatedLabel: 'آخری اپ ڈیٹ',
    invalidTokenTitle: 'ٹریکنگ ٹوکن غلط یا زائد المیعاد ہے',
    invalidTokenDefault: 'فراہم کردہ کیو آر کوڈ یا ٹریکنگ ٹوکن درست نہیں، زائد المیعاد ہے یا منسوخ کر دیا گیا ہے۔ براہ کرم رسید چیک کریں یا استقبالیہ سے رابطہ کریں۔',
    giveFeedbackCta: 'اس برانچ کے لیے رائے دیں',

    // Ticket statuses
    statusWaiting: 'قطار میں منتظر',
    statusCalled: 'بلایا گیا ہے — کاؤنٹر پر تشریف لے جائیں',
    statusServing: 'کاؤنٹر پر خدمت جاری ہے',
    statusHeld: 'عارضی طور پر روکا گیا',
    statusCompleted: 'خدمت مکمل ہو گئی',
    statusSkipped: 'غیر حاضر / چھوڑ دیا گیا',
    statusCancelled: 'منسوخ شدہ',
    statusCleared: 'قطار بند ہو گئی',
    statusUnknown: 'صورتحال اپ ڈیٹ ہو رہی ہے',

    // Feedback
    feedbackEyebrow: 'شہری رائے',
    feedbackHeading: 'اپنے تجربے کے بارے میں رائے دیں',
    feedbackSubheading: 'وہ برانچ منتخب کریں جہاں آپ تشریف لے گئے۔ آپ کی رائے بے نام ہے اور خدمات کو بہتر بنانے میں مدد دیتی ہے۔',
    branchSelectLabel: 'برانچ منتخب کریں',
    branchSelectPlaceholder: 'ایک فعال برانچ منتخب کریں…',
    loadingBranches: 'فعال برانچز لوڈ ہو رہی ہیں…',
    noBranchesError: 'اس وقت کوئی فعال برانچ دستیاب نہیں۔ براہ کرم تھوڑی دیر بعد کوشش کریں۔',
    queueNumberLabel: 'قطار / ٹکٹ نمبر',
    optionalBadge: 'اختیاری',
    queueNumberPlaceholder: 'مثال: A-108 (نہ ہو تو خالی چھوڑ دیں)',
    queueNumberHint: 'اختیاری — اپنے دورے سے منسلک کرنے کے لیے ٹکٹ نمبر درج کریں، یا بغیر ٹکٹ نمبر کے رائے جمع کروانے کے لیے خالی چھوڑ دیں۔',
    verifyBtn: 'تصدیق کریں',
    verifyingBtn: 'تصدیق جاری ہے…',
    clearQueueBtn: 'ٹکٹ نمبر صاف کریں',
    queueVerifiedPrefix: 'تصدیق شدہ',
    loadingQuestionnaire: 'برانچ کا سوالنامہ لوڈ ہو رہا ہے…',
    requiredTag: 'لازمی',
    optionalTag: 'اختیاری',
    piiWarning: 'براہ کرم جمع کروانے سے پہلے فون نمبر، شناختی کارڈ نمبر یا ای میل ہٹا دیں۔',
    submitFeedbackBtn: 'رائے جمع کروائیں',
    submittingBtn: 'جمع کروایا جا رہا ہے…',
    validationRequiredPrefix: 'براہ کرم جمع کروانے سے پہلے تمام لازمی سوالات کے جوابات دیں۔',
    validationBranchRequired: 'براہ کرم پہلے ایک فعال برانچ منتخب کریں۔',
    validationQueueInvalid: 'براہ کرم درست ٹکٹ نمبر درج کریں یا بغیر ٹکٹ نمبر کے جمع کروانے کے لیے خانہ خالی کر دیں۔',
    validationEmptyForm: 'براہ کرم کم از کم ایک سوال کا جواب دیں۔',
    yesDefault: 'جی ہاں',
    noDefault: 'نہیں',
    emojiLabels: ['نہایت کمزور', 'کمزور', 'مناسب', 'اچھا', 'شاندار'],
    starLabels: ['1 / 5', '2 / 5', '3 / 5', '4 / 5', '5 / 5'],

    // Confirmation
    confirmTitle: 'آپ کی رائے محفوظ ہو گئی',
    confirmReference: 'تصدیقی حوالہ نمبر',
    confirmBranch: 'برانچ',
    confirmQueue: 'قطار نمبر',
    confirmNoQueue: 'بغیر قطار نمبر کے جمع کروائی گئی',
    confirmTime: 'وقت',
    backHomeBtn: 'ہوم پیج پر واپس جائیں',
    submitAnotherBtn: 'ایک اور رائے جمع کروائیں',

    // Not found
    notFoundTitle: 'صفحہ دستیاب نہیں',
    notFoundBody: 'آپ کا مطلوبہ عوامی سروس صفحہ موجود نہیں ہے۔',
  },
} as const;
