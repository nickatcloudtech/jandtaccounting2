require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const session = require('express-session');
const bcrypt = require('bcrypt');
const helmet = require('helmet');
const { RateLimiterMemory } = require('rate-limiter-flexible');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const crypto = require('crypto');
const defaults = require('./defaults');
const app = express();
// Render's proxy sits in front of the app; use the visitor's IP (X-Forwarded-For) for rate limits
app.set('trust proxy', 1);
// Settings from .env. Anything missing disables only the feature that needs it, so the public site stays up.
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH;
const RECAPTCHA_SITE_KEY = process.env.RECAPTCHA_SITE_KEY || '';
const RECAPTCHA_SECRET = process.env.RECAPTCHA_SECRET;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || 'help@jandtaccounting.com';
const SITE_URL = (process.env.SITE_URL || 'https://jandtaccounting.com').replace(/\/$/, '');
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  console.warn('SESSION_SECRET is not set; using a random one, so logins reset on every restart.');
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
}
if (!ADMIN_USERNAME || !ADMIN_PASSWORD_HASH) console.warn('ADMIN_USERNAME / ADMIN_PASSWORD_HASH not set; dashboard login is disabled.');
if (!RECAPTCHA_SITE_KEY || !RECAPTCHA_SECRET) console.warn('RECAPTCHA_SITE_KEY / RECAPTCHA_SECRET not set; form downloads will fail verification.');
// Escape text for HTML output
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Plain text from the dashboard → HTML: escaped, emails/URLs/phones linked, blank line = new paragraph, newline = line break
function richText(text) {
  const linked = esc(text)
    .replace(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '<a href="mailto:$1">$1</a>')
    .replace(/(^|[\s(])((?:https?:\/\/|www\.)[^\s<)]+)/g, (m, pre, url) => `${pre}<a href="${url.startsWith('www.') ? 'https://' + url : url}" target="_blank" rel="noopener">${url}</a>`)
    .replace(/(^|[\s(])(\d{3}-\d{3}-\d{4})\b/g, (m, pre, num) => `${pre}<a href="tel:${num.replace(/-/g, '')}">${num}</a>`);
  return linked.split(/\n\s*\n/).map(p => `<p>${p.trim().replace(/\n/g, '<br>')}</p>`).join('');
}
// JSON safe to drop inside a <script> tag
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}
function getMailer() {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
  });
}
// MongoDB Connection with Logging
mongoose.connect(process.env.MONGODB_URI).then(() => {
  console.log('MongoDB connected successfully');
}).catch(err => {
  console.error('MongoDB connection error:', err);
});
mongoose.connection.on('error', err => {
  console.error('MongoDB error:', err);
});
// Define Schemas
const AlertSchema = new mongoose.Schema({
  title: String,
  content: String,
  color: String,
  active: Boolean,
  orientation: String,
  enableTitle: Boolean,
  enableContent: Boolean
});
const Alert = mongoose.model('Alert', AlertSchema, 'alerts');
const NewsSchema = new mongoose.Schema({
  title: String,
  content: String,
  lastUpdated: Date
});
const News = mongoose.model('News', NewsSchema, 'news');
const FaqSchema = new mongoose.Schema({
  title: String,
  content: String,
  lastUpdated: Date
});
const Faq = mongoose.model('Faq', FaqSchema, 'faqs');
const FormSchema = new mongoose.Schema({
  title: String,
  content: String,
  lastUpdated: Date,
  filename: String
});
const Form = mongoose.model('Form', FormSchema, 'forms');
const ClassSchema = new mongoose.Schema({
  title: String,
  content: String,
  lastUpdated: Date,
  active: Boolean,
  roster: [{
    firstName: String,
    lastName: String,
    email: String,
    date: Date
  }]
});
const Class = mongoose.model('Class', ClassSchema, 'classes');
// Site Content tab: ordered lists edited in the dashboard
const Link = mongoose.model('Link', new mongoose.Schema({
  title: String,
  content: String,
  order: Number
}), 'links');
const Service = mongoose.model('Service', new mongoose.Schema({
  title: String,
  content: String,
  order: Number
}), 'services');
const Meeting = mongoose.model('Meeting', new mongoose.Schema({
  title: String,
  content: String,
  url: String,
  audience: { type: String, enum: ['new', 'existing'] },
  order: Number
}), 'meetings');
// Single text blocks (About page)
const Setting = mongoose.model('Setting', new mongoose.Schema({
  key: { type: String, unique: true },
  value: String
}), 'settings');
// Analytics events; removed automatically after two years
const Event = mongoose.model('Event', new mongoose.Schema({
  type: String,
  label: String,
  at: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 730 }
}), 'events');
const MODELS = { news: News, faq: Faq, forms: Form, classes: Class, links: Link, services: Service, meetings: Meeting };
const ORDERED_SECTIONS = ['links', 'services', 'meetings'];
// Events the browser may report through /track; the server records the rest itself
const CLIENT_EVENTS = ['book_open', 'book_click', 'form_download'];
const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|preview|curl|wget|python|headless|monitor/i;
function recordEvent(type, label) {
  Event.create({ type, label: label ? String(label).slice(0, 200) : undefined })
    .catch(err => console.error('Error recording event:', err));
}
// Initialize Default Data if Collections are Empty
(async () => {
  try {
    if (await News.countDocuments() === 0) {
      await News.create({ title: 'Default News Title', content: 'Default news content', lastUpdated: new Date() });
      console.log('Default news initialized');
    }
    if (await Faq.countDocuments() === 0) {
      await Faq.create({ title: 'Default FAQ Title', content: 'Default FAQ content', lastUpdated: new Date() });
      console.log('Default FAQ initialized');
    }
    if (await Form.countDocuments() === 0) {
      console.log('Forms collection is empty, no defaults needed');
    }
    if (await Class.countDocuments() === 0) {
      await Class.create({ title: 'Default Class Title', content: 'Default class content', lastUpdated: new Date(), active: false, roster: [] });
      console.log('Default class initialized');
    }
    if (await Alert.countDocuments() === 0) {
      await Alert.create({ title: '', content: '', color: 'warning', active: false, orientation: 'top', enableTitle: true, enableContent: true });
      console.log('Default alert initialized');
    }
    for (const [section, model] of [['links', Link], ['services', Service], ['meetings', Meeting]]) {
      if (await model.countDocuments() === 0) {
        await model.insertMany(defaults[section].map((item, order) => ({ ...item, order })));
        console.log(`Default ${section} initialized`);
      }
    }
    if (!await Setting.exists({ key: 'about' })) {
      await Setting.create({ key: 'about', value: defaults.about });
      console.log('Default about text initialized');
    }
  } catch (err) {
    console.error('Error initializing defaults:', err);
  }
})();
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(session({ secret: SESSION_SECRET, resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'lax' } }));
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://www.google.com/recaptcha/", "https://www.gstatic.com/recaptcha/"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdn.jsdelivr.net"],
      connectSrc: ["'self'", "https://www.google.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdn.jsdelivr.net"],
      imgSrc: ["'self'", "data:", "https://images.pexels.com", "https://via.placeholder.com"],
      frameSrc: ["'self'", "https://www.google.com/recaptcha/"]
    }
  }
}));
// Rate limiter: 5 attempts per minute per IP for login
const rateLimiter = new RateLimiterMemory({
  points: 5, // 5 attempts
  duration: 60 // per minute
});
// Public form limits per IP: contact messages and class signups, and analytics pings
const contactLimiter = new RateLimiterMemory({ points: 5, duration: 600 });
const signupLimiter = new RateLimiterMemory({ points: 10, duration: 600 });
const trackLimiter = new RateLimiterMemory({ points: 60, duration: 60 });
// Uploaded forms are stored in MongoDB (GridFS bucket "formfiles"), because Render's disk is wiped on every deploy.
// Files in uploads/forms are still served as a fallback for local copies.
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
  if (file.mimetype === 'application/pdf' || file.mimetype === 'application/vnd.ms-excel' || file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    cb(null, true);
  } else {
    cb(new Error('Only PDFs and Excel files (.xls, .xlsx) allowed'));
  }
},
  limits: { fileSize: 12 * 1024 * 1024 } // 12MB limit
});
// Waits for the connection like Mongoose queries do; connection.db doesn't exist until connected
async function formBucket() {
  await mongoose.connection.asPromise();
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'formfiles' });
}
async function storeFormFile(file) {
  const filename = Date.now() + path.extname(file.originalname).toLowerCase();
  const bucket = await formBucket();
  await new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(filename, { metadata: { contentType: file.mimetype, originalName: file.originalname } });
    stream.on('finish', resolve).on('error', reject);
    stream.end(file.buffer);
  });
  return filename;
}
async function deleteFormFile(filename) {
  if (!filename) return;
  const bucket = await formBucket();
  for (const f of await bucket.find({ filename }).toArray()) await bucket.delete(f._id);
  const diskPath = path.join(__dirname, 'uploads/forms', path.basename(filename));
  if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
}
// Filenames that have a stored file, to flag forms whose file is missing
async function storedFormFiles() {
  const names = new Set((await (await formBucket()).find({}, { projection: { filename: 1 } }).toArray()).map(f => f.filename));
  try { fs.readdirSync(path.join(__dirname, 'uploads/forms')).forEach(n => names.add(n)); } catch (e) {}
  return names;
}
app.get('/forms/:filename', async (req, res, next) => {
  if (!req.session.captchaVerified && !req.session.authenticated) return res.status(403).send('Verification required');
  const filename = path.basename(req.params.filename);
  try {
    const bucket = await formBucket();
    const [file] = await bucket.find({ filename }).sort({ uploadDate: -1 }).limit(1).toArray();
    if (!file) {
      const diskPath = path.join(__dirname, 'uploads/forms', filename);
      return fs.existsSync(diskPath) ? res.sendFile(diskPath) : res.status(404).send('File not found');
    }
    res.set('Content-Type', (file.metadata && file.metadata.contentType) || 'application/octet-stream');
    res.set('Content-Length', String(file.length));
    bucket.openDownloadStream(file._id).on('error', next).pipe(res);
  } catch (err) {
    next(err);
  }
});
app.use('/images', express.static('images'));
// Authentication middleware
function isAuthenticated(req, res, next) {
  if (req.session.authenticated) {
    return next();
  }
  res.redirect('/schwertfisch');
}
// Main page: Renders data as stacked cards with Bootstrap
app.get('/', async (req, res) => {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const newsData = await News.find().sort({ lastUpdated: -1 });
    const faqData = await Faq.find().sort({ lastUpdated: -1 });
    const formsData = await Form.find().sort({ lastUpdated: -1 });
    const classesData = await Class.find().sort({ lastUpdated: -1 });
    const alertData = await Alert.findOne() || { title: '', content: '', color: 'warning', active: false, orientation: 'top', enableTitle: true, enableContent: true };
    console.log('Retrieved news:', newsData.length);
    console.log('Retrieved FAQs:', faqData.length);
    console.log('Retrieved forms:', formsData.length);
    console.log('Retrieved classes:', classesData.length);
    console.log('Retrieved alert:', alertData ? 'Yes' : 'No');
    const linksData = await Link.find().sort({ order: 1 });
    const servicesData = await Service.find().sort({ order: 1 });
    const meetingsData = await Meeting.find().sort({ order: 1 });
    const aboutSetting = await Setting.findOne({ key: 'about' });
    const aboutText = aboutSetting ? aboutSetting.value : defaults.about;
    const storedFiles = await storedFormFiles();
    const newMeetings = meetingsData.filter(m => m.audience === 'new');
    const existingMeetings = meetingsData.filter(m => m.audience !== 'new');
    const meetingOption = m => `
              <a class="book-option" href="${esc(m.url)}" target="_blank" rel="noopener" data-meeting="${esc(m.title)}">
                <strong>${esc(m.title)}</strong>
                <span>${esc(m.content)}</span>
              </a>`;
    if (!BOT_UA.test(req.get('user-agent') || '')) recordEvent('page_view');
    const siteDescription = 'J & T Accounting Services provides accounting, tax preparation, business start-up and consulting for businesses and individuals in all 50 states.';
    let html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>J&T Accounting Services | Accounting & Tax Preparation</title>
      <meta name="description" content="${siteDescription}">
      <link rel="canonical" href="${SITE_URL}/">
      <link rel="icon" href="/images/AccountingServices-R2.png">
      <meta property="og:type" content="website">
      <meta property="og:site_name" content="J&T Accounting Services">
      <meta property="og:title" content="J&T Accounting Services">
      <meta property="og:description" content="${siteDescription}">
      <meta property="og:url" content="${SITE_URL}/">
      <meta property="og:image" content="${SITE_URL}/images/AccountingServices-R2.png">
      <meta name="twitter:card" content="summary">
      <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
      <link href="https://cdn.jsdelivr.net/npm/bootstrap-icons@1.10.0/font/bootstrap-icons.css" rel="stylesheet">
      <link href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&display=swap" rel="stylesheet">
      <style>
        body { font-family: 'Open Sans', sans-serif; background-color: #f8f9fa; color: #333; }
body { padding-top: 70px; }
       .navbar { background-color: #001f3f; }
        .navbar-brand { color: white; font-weight: 700; font-size: 1.5rem; }
        .nav-link { color: white; font-weight: 600; }
        .btn-contact { background-color: #ffd700; border-color: #ffd700; color: #001f3f; border-radius: 20px; font-weight: 600; }
.hero {padding: 6rem 0; display: flex; flex-direction: column; justify-content: center; align-items: center; background-image: linear-gradient(rgba(0,0,0,0.5), rgba(0,0,0,0.5)), url("/images/ranch.jpg"); background-size: cover; background-position: center; background-repeat: no-repeat;}
.hero-logo {
    /* Remove absolute positioning */
    position: static;
    width: 300px; /* Adjusted width for centering; adjust as needed */
    height: auto;
    margin-bottom: 1rem; /* Space below logo for the title */
 }
        .hero h1 { font-size: 3rem; font-weight: 700; }
        .description { text-align: center; padding: 2rem 0; color: #6c757d; font-size: 1.1rem; }
        .icons { text-align: center; padding: 2rem 0; }
        .icon { font-size: 3rem; color: #8fb98b; margin: 1rem; }
        .card { border: none; box-shadow: 0 2px 8px rgba(0,0,0,0.1); border-radius: 10px; }
        .card-header { background-color: #001f3f; color: white; font-weight: 600; border-top-left-radius: 10px; border-top-right-radius: 10px; }
        .section { display: none; padding: 2rem 0; }
        .section.active { display: block; }
        .btn { border-radius: 20px; font-weight: 600; }
        h2 { font-weight: 700; color: #001f3f; }
@media (max-width: 576px) {
  .card-body { padding: 1rem; font-size: 1rem; }
  .hero h1 { font-size: 2rem; }
  .description { font-size: 1rem; padding: 1rem 0; }
  .btn { font-size: 1rem; }
}
@media (max-width: 991px) {
  .navbar-collapse {
    position: relative;
    height: auto !important;
    background-color: #001f3f; /* Matches navbar bg for consistency */
  }
}
.accordion-button { background-color: #001f3f; color: white; font-weight: 600; }
.accordion-button:not(.collapsed) { background-color: #001f3f; color: white; }
.accordion-button:focus { box-shadow: none; }
.btn-book { margin-top: 2rem; padding: 0.9rem 2.5rem; font-size: 1.4rem; border-radius: 30px; box-shadow: 0 4px 14px rgba(0,0,0,0.35); }
.btn-book:hover { background-color: #ffe34d; border-color: #ffe34d; color: #001f3f; }
.book-option { display: block; padding: 0.9rem 1rem; margin-bottom: 0.6rem; border: 1px solid #dee2e6; border-radius: 10px; text-decoration: none; color: #001f3f; }
.book-option:hover { background-color: #f1f5f9; border-color: #001f3f; }
.book-option strong { display: block; }
.book-option span { font-size: 0.9rem; color: #6c757d; }
.site-footer { text-align: center; padding: 2rem 0 5rem; font-size: 0.85rem; color: #6c757d; }
      </style>
      <script src="https://www.google.com/recaptcha/api.js" async defer></script>
    </head>
    <body>
      <nav class="navbar navbar-expand-lg navbar-dark fixed-top">
        <div class="container-fluid">
          <a class="navbar-brand" href="#"><img src="/images/AccountingServices-R2.png" alt="Logo" style="height: 40px; margin-right: 10px;">J & T Accounting</a>
          <button class="navbar-toggler" type="button" data-bs-toggle="collapse" data-bs-target="#navbarNav" aria-controls="navbarNav" aria-expanded="false" aria-label="Toggle navigation">
            <span class="navbar-toggler-icon"></span>
          </button>
          <div class="collapse navbar-collapse" id="navbarNav">
            <ul class="navbar-nav ms-auto">
              <li class="nav-item"><a class="nav-link" href="#home">Home</a></li>
              <li class="nav-item"><a class="nav-link" href="#about">About</a></li>
              <li class="nav-item"><a class="nav-link" href="#services">Services</a></li>
              <li class="nav-item"><a class="nav-link" href="#classes">Classes</a></li>
              <li class="nav-item"><a class="nav-link" href="#forms">Forms</a></li>
              <li class="nav-item"><a class="nav-link" href="#news">News</a></li>
              <li class="nav-item"><a class="nav-link" href="#faq">FAQ</a></li>
              <li class="nav-item"><a class="nav-link" href="#contact">Contact</a></li>
              <li class="nav-item"><a class="nav-link" href="#links">Links</a></li>
              <li class="nav-item"><a class="nav-link" href="#existingclients">Existing Clients</a></li>
              <li class="nav-item"><button class="btn btn-contact ms-2" data-bs-toggle="modal" data-bs-target="#bookModal">Book A Meeting</button></li>
            </ul>
          </div>
        </div>
      </nav>
      <div id="home" class="section active container mt-4">
 ${alertData.active && alertData.orientation === 'top' ? `<div class="alert alert-${alertData.color}" role="alert" style="position: fixed; top: 70px; left: 0; width: 100%; z-index: 1020;">
          ${alertData.enableTitle ? `<h4 class="alert-heading">${alertData.title}</h4>` : ''}
          ${alertData.enableTitle && alertData.enableContent ? '<hr>' : ''}
          ${alertData.enableContent ? `<p class="mb-0">${alertData.content}</p>` : ''}
        </div>` : ''}
 <div class="hero">
  <img style="margin: 10px auto 0 auto;" src="/images/AccountingServices-R2.png" alt="Logo" class="hero-logo">
  <h1 style="color: white; font-weight: 700; font-size: 3rem; margin: 0 0 0.5rem 0; text-align: center;">J&T Accounting Services</h1>
  <h2 style="color: white; font-weight: 400; font-size: 1.5rem; margin: 0; text-align: center;">Supporting you & your growing business.</h2>
  <button class="btn btn-contact btn-book" data-bs-toggle="modal" data-bs-target="#bookModal">Book A Meeting</button>
</div>
<img style="width: 320px; height: 320px; border-radius: 10px; display: block; margin: 40px auto 40px auto;" src="/images/US.jpg" alt="Tiffiny and James">
        <div class="text-center mb-4">
          <button class="btn btn-contact" onclick="showSection('contact')">Schedule a Free Consultation</button>
        </div>
        <div class="description">
          J & T Accounting provides financial guidance for businesses through planning and ongoing advisement. We also support individuals with personal accounting and tax needs. Our approach is focused on establishing relationships with our clients, so we have a vested interest in helping them achieve their strategic goals.
        </div>
        <div class="icons">
          <i class="bi bi-briefcase-fill icon"></i>
          <i class="bi bi-file-earmark-text-fill icon"></i>
          <i class="bi bi-graph-up-arrow icon"></i>
        </div>
 ${alertData.active && alertData.orientation === 'bottom' ? `<div class="alert alert-${alertData.color}" role="alert" style="position: fixed; bottom: 0; left: 0; width: 100%; z-index: 1020;">
          ${alertData.enableTitle ? `<h4 class="alert-heading">${alertData.title}</h4>` : ''}
          ${alertData.enableTitle && alertData.enableContent ? '<hr>' : ''}
          ${alertData.enableContent ? `<p class="mb-0">${alertData.content}</p>` : ''}
        </div>` : ''}
      </div>
      <div id="about" class="section container mt-4">
        <h2>About J&T Accounting Services</h2>
          <img style="width: 500px; max-width: 100%; height: auto; border-radius: 10px; display: block; margin: 50px auto 50px auto;" src="/images/US.jpg" alt="Tiffiny and James">
        ${richText(aboutText)}

	<div class="text-center mb-4">
          <button class="btn btn-contact" onclick="showSection('contact')">Contact Us Today!</button>
        </div>
	</div>
      <div id="services" class="section container mt-4">
        <h2>Services</h2>
        <div class="row">
          ${servicesData.map(s => `
          <div class="col-12 col-md-6 col-lg-3 mb-3">
            <div class="card h-100">
              <div class="card-header"><strong>${esc(s.title)}</strong></div>
              <div class="card-body">
                ${richText(s.content)}
              </div>
            </div>
          </div>
          `).join('')}
        </div>
      </div>
      <div id="classes" class="section container mt-4">
        <h2>Classes</h2>
        <div class="row">
          ${classesData ? classesData.map(c => `
            <div class="col-12 mb-3">
              <div class="card">
                <div class="card-header" style="background-color: #001f3f; color: white;"><strong>${c.title}</strong></div>
                <div class="card-body">
                  ${c.content}
                  ${c.active ? `<div class="mt-3"><button class="btn btn-primary btn-sm" onclick="openSignupModal('${c._id}')">Sign Up</button></div>` : ''}
                </div>
                <div class="card-footer text-muted">
                  <small><i><strong>Last Updated: <span class="local-datetime" data-iso="${c.lastUpdated}">${formatter.format(new Date(c.lastUpdated))}</span></strong></i></small>
                </div>
              </div>
            </div>
          `).join('') : ''}
        </div>
      </div>
      <div id="forms" class="section container mt-4">
        <h2>Forms</h2>
        <div class="row">
          ${formsData ? formsData.map(f => `
            <div class="col-12 mb-3">
              <div class="card">
                <div class="card-header"><strong>${f.title}</strong></div>
                <div class="card-body">
                  ${f.content}
                  ${f.filename && storedFiles.has(f.filename) ? `<button onclick="attemptDownload('/forms/${f.filename}', this.dataset.title)" data-title="${esc(f.title)}" class="btn btn-primary btn-sm">Download Form</button>` : ''}
                </div>
                <div class="card-footer text-muted">
                  <small><i><strong>Last Updated: <span class="local-datetime" data-iso="${f.lastUpdated}">${formatter.format(new Date(f.lastUpdated))}</span></strong></i></small>
                </div>
              </div>
            </div>
          `).join('') : ''}
        </div>
      </div>
      <div id="news" class="section container mt-4">
        <h2>News</h2>
        <div class="row">
          ${newsData ? newsData.map(n => `
            <div class="col-12 mb-3">
              <div class="card">
                <div class="card-header"><strong>${n.title}</strong></div>
                <div class="card-body">
                  ${n.content}
                </div>
                <div class="card-footer text-muted">
                  <small><i><strong>Last Updated: <span class="local-datetime" data-iso="${n.lastUpdated}">${formatter.format(new Date(n.lastUpdated))}</span></strong></i></small>
                </div>
              </div>
            </div>
          `).join('') : ''}
        </div>
      </div>
      <div id="faq" class="section container mt-4">
        <h2>FAQ</h2>
        <div class="accordion" id="faqAccordion">
          ${faqData ? faqData.map((f, index) => `
            <div class="accordion-item">
              <h2 class="accordion-header" id="heading${index}">
                <button class="accordion-button collapsed" type="button" data-bs-toggle="collapse" data-bs-target="#collapse${index}" aria-expanded="false" aria-controls="collapse${index}">
                  ${f.title}
                </button>
              </h2>
              <div id="collapse${index}" class="accordion-collapse collapse" aria-labelledby="heading${index}" data-bs-parent="#faqAccordion">
                <div class="accordion-body">
                  ${f.content}
                  <small><i><strong>Last Updated: <span class="local-datetime" data-iso="${f.lastUpdated}">${formatter.format(new Date(f.lastUpdated))}</span></strong></i></small>
                </div>
              </div>
            </div>
          `).join('') : ''}
        </div>
      </div>
      <div id="contact" class="section container mt-4">
        <h2>Contact Us</h2>
        <p>See how our accounting expertise and personalized services can save you time, money, and frustration with managing your finances. We offer both free introductory consultations and fee-based analysis and ongoing advice.</p>
        <p>Book a meeting online, call, or use the form below to set up an appointment.</p>
        <div class="mb-4">
          <button class="btn btn-contact btn-lg" data-bs-toggle="modal" data-bs-target="#bookModal">Book A Meeting</button>
        </div>
        <div class="alert alert-info mb-4" role="alert">
          <p><strong>Mailing Address</strong></p>
          <p>HC 74 Box 5110</p>
          <p>Adamsville, UT 84731-5116</p>
          <p class="mb-0">If you are sending us information via UPS or FedEx, please contact us for an alternative address.</p>
        </div>
        <p class="mb-4">Email Us: <b><a href="mailto:help@jandtaccounting.com">help@jandtaccounting.com</a></b></p>
        <p class="mb-4">Call Us: <b>435-233-2925 (Inside Utah) 951-409-3081 (Nationwide)</b></p>
        <div class="container mt-4">
          <form id="contact-form">
            <div class="mb-3">
              <label for="firstName" class="form-label">First Name (Required)</label>
              <input type="text" class="form-control" id="firstName" name="firstName" required>
            </div>
            <div class="mb-3">
              <label for="lastName" class="form-label">Last Name (Required)</label>
              <input type="text" class="form-control" id="lastName" name="lastName" required>
            </div>
            <div class="mb-3">
              <label for="email" class="form-label">Email Address (Required)</label>
              <input type="email" class="form-control" id="email" name="email" required>
            </div>
            <div class="mb-3">
              <label for="phone" class="form-label">Phone Number (Required)</label>
              <input type="tel" class="form-control" id="phone" name="phone" required>
            </div>
            <div class="mb-3">
              <label for="message" class="form-label">How Can We Help You?</label>
              <textarea class="form-control" id="message" name="message" rows="3"></textarea>
            </div>
            <button type="submit" class="btn btn-primary">Submit</button>
          </form>
        </div>
      </div>
     <div id="links" class="section container mt-4">
  <h2>Links</h2>
  <ul class="list-group list-group-flush">
    ${linksData.map(l => `
    <li class="list-group-item">
      <strong>${esc(l.title)}</strong>
      ${richText(l.content)}
    </li>`).join('')}
  </ul>
</div>
      <div id="existingclients" class="section container mt-4">
        <h2>Existing Clients</h2>
        <p>Thanks for being a loyal customer.</p>
        <div class="alert alert-info mb-4" role="alert">
          <p><strong>Mailing Address:</strong> HC 74 Box 5110, Adamsville, UT 84731-5116</p>
          <p>If you are sending us information via UPS or FedEx, please contact us for an alternative address.</p>
        </div>
        <p class="mb-4">Email Us: <b><a href="mailto:help@jandtaccounting.com">help@jandtaccounting.com</a></b></p>
        <p class="mb-4">Call Us: <b>435-233-2925 (Inside Utah) 951-409-3081 (Nationwide)</b></p>
	<h3>Log in to your Tax Dome account here</h3>
        <p class="mb-4"><a href="https://jtaccountingservicesllc.taxdome.com/" target="_blank">J&amp;T Accounting Services TaxDome Site</a></p>
        <h3>Schedule a Meeting</h3>
        ${existingMeetings.map(m => `
        <h4 class="h5 mt-3">${esc(m.content)}</h4>
        <p class="mb-3"><a href="${esc(m.url)}" target="_blank" rel="noopener" data-meeting="${esc(m.title)}">Schedule a ${esc(m.title)}</a></p>`).join('')}
        <button class="btn btn-contact mt-2" data-bs-toggle="modal" data-bs-target="#bookModal">See All Meeting Options</button>
      </div>
      <footer class="site-footer">&copy; <span id="copyright-year"></span> J &amp; T Accounting Services, LLC</footer>
      <!-- Book A Meeting Modal -->
      <div class="modal fade" id="bookModal" tabindex="-1" aria-labelledby="bookModalLabel" aria-hidden="true">
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content">
            <div class="modal-header">
              <h5 class="modal-title" id="bookModalLabel">Book A Meeting</h5>
              <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
            </div>
            <div class="modal-body">
              ${newMeetings.length ? `<p class="mb-2"><strong>New clients</strong></p>${newMeetings.map(meetingOption).join('')}` : ''}
              ${existingMeetings.length ? `<p class="mt-3 mb-2"><strong>Existing clients</strong></p>${existingMeetings.map(meetingOption).join('')}` : ''}
              <p class="mt-3 mb-0 text-muted" style="font-size: 0.9rem;">Prefer to call? 435-233-2925 (Inside Utah) or 951-409-3081 (Nationwide)</p>
            </div>
          </div>
        </div>
      </div>
      <!-- CAPTCHA Modal -->
      <div class="modal fade" id="captchaModal" tabindex="-1" aria-hidden="true">
        <div class="modal-dialog">
          <div class="modal-content">
            <div class="modal-header">
              <h5 class="modal-title">Verify CAPTCHA to Download</h5>
              <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
            </div>
            <div class="modal-body">
              <div class="g-recaptcha" data-sitekey="${esc(RECAPTCHA_SITE_KEY)}" data-callback="onCaptchaSuccess"></div>
            </div>
          </div>
        </div>
      </div>
      <!-- Signup Modal -->
      <div class="modal fade" id="signupModal" tabindex="-1" aria-hidden="true">
        <div class="modal-dialog">
          <div class="modal-content">
            <div class="modal-header">
              <h5 class="modal-title">Sign Up for Class</h5>
              <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
            </div>
            <div class="modal-body">
              <div class="mb-3">
                <label for="signup-first" class="form-label">First Name (Required)</label>
                <input type="text" class="form-control" id="signup-first" required>
              </div>
              <div class="mb-3">
                <label for="signup-last" class="form-label">Last Name (Required)</label>
                <input type="text" class="form-control" id="signup-last" required>
              </div>
              <div class="mb-3">
                <label for="signup-email" class="form-label">Email Address (Required)</label>
                <input type="email" class="form-control" id="signup-email" required>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
              <button type="button" class="btn btn-primary" onclick="submitSignup()">Confirm</button>
            </div>
          </div>
        </div>
      </div>
      <script src="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/js/bootstrap.bundle.min.js"></script>
      <script>
        let downloadUrl = '';
        // Anonymous usage counts for the dashboard's Analytics tab
        function track(type, label) {
          fetch('/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, label }), keepalive: true }).catch(() => {});
        }
        document.getElementById('bookModal').addEventListener('show.bs.modal', () => track('book_open'));
        document.querySelectorAll('[data-meeting]').forEach(a => a.addEventListener('click', () => track('book_click', a.dataset.meeting)));
        let currentClassId = '';
        function attemptDownload(url, title) {
          track('form_download', title);
          fetch('/check-verified')
            .then(response => response.json())
            .then(data => {
              if (data.verified) {
                window.location.href = url;
              } else {
                downloadUrl = url;
                var myModal = new bootstrap.Modal(document.getElementById('captchaModal'));
                myModal.show();
              }
            });
        }
        function onCaptchaSuccess(token) {
          fetch('/verify-captcha', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
          }).then(response => {
            if (response.ok) {
              window.location.href = downloadUrl;
            } else {
              alert('CAPTCHA verification failed');
            }
          }).finally(() => bootstrap.Modal.getInstance(document.getElementById('captchaModal')).hide());
        }
        function openSignupModal(classId) {
          currentClassId = classId;
          var myModal = new bootstrap.Modal(document.getElementById('signupModal'));
          myModal.show();
        }
        function submitSignup() {
          const first = document.getElementById('signup-first').value.trim();
          const last = document.getElementById('signup-last').value.trim();
          const email = document.getElementById('signup-email').value.trim();
          if (!first || !last || !email) {
            alert('Please fill all required fields.');
            return;
          }
          fetch('/signup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: first, lastName: last, email, classId: currentClassId })
          }).then(response => {
            if (response.ok) {
              alert('Signed up successfully!');
              bootstrap.Modal.getInstance(document.getElementById('signupModal')).hide();
              document.getElementById('signup-first').value = '';
              document.getElementById('signup-last').value = '';
              document.getElementById('signup-email').value = '';
            } else {
              alert('Signup failed');
            }
          });
        }
        // Each section has its own URL (#about, #links, ...) so it can be linked, bookmarked and reached with Back.
        // #book shows the home page with the Book A Meeting window open.
        function renderSection() {
          let sectionId = location.hash.slice(1) || 'home';
          const openBooking = sectionId === 'book';
          if (openBooking || !document.getElementById(sectionId) || !document.getElementById(sectionId).classList.contains('section')) sectionId = 'home';
          document.querySelectorAll('.section').forEach(sec => sec.classList.remove('active'));
          document.getElementById(sectionId).classList.add('active');
          // After the browser's own jump to the matching id
          setTimeout(() => window.scrollTo(0, 0), 0);
          const collapse = document.querySelector('.navbar-collapse');
          if (collapse.classList.contains('show')) {
            new bootstrap.Collapse(collapse).hide();
          }
          if (openBooking) bootstrap.Modal.getOrCreateInstance(document.getElementById('bookModal')).show();
        }
        function showSection(sectionId) {
          if (location.hash === '#' + sectionId) renderSection();
          else location.hash = sectionId;
        }
        window.addEventListener('hashchange', renderSection);
        window.addEventListener('load', () => setTimeout(() => window.scrollTo(0, 0), 0));
        renderSection();
        document.querySelectorAll('.local-datetime').forEach(span => {
          const date = new Date(span.dataset.iso);
          span.textContent = new Intl.DateTimeFormat(navigator.language, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
        });
       document.getElementById('contact-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(e.target);
  const response = await fetch('/send-contact', { method: 'POST', body: formData });
  if (response.ok) {
    alert('Message sent!');
    e.target.reset();
  } else {
    const errorText = await response.text(); // Get the server's error message
    console.error('Form submission error:', errorText); // Log to browser console for debugging
    alert('Error sending message: ' + errorText); // Show detailed alert (using single quotes as you tried)
  }
});
document.getElementById('copyright-year').textContent = new Date().getFullYear();
      </script>
</body>
    </html>
  `;
    res.send(html);
  } catch (err) {
    console.error('Error rendering main page:', err);
    res.status(500).send('Server error');
  }
});
// Login page with Bootstrap
app.get('/schwertfisch', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Login</title>
      <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
      <link href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&display=swap" rel="stylesheet">
      <style>
        body { font-family: 'Open Sans', sans-serif; background-color: #f8f9fa; color: #333; }
        .btn-primary { background-color: #8fb98b; border-color: #8fb98b; border-radius: 20px; font-weight: 600; color: white; }
        .btn-primary:hover { background-color: #79a076; }
        h1 { color: #001f3f; font-weight: 700; }
footer { text-align: center; margin-top: 2rem; font-size: 0.8rem; color: #6c757d; font-style: italic; }
footer a { color: #6c757d; text-decoration: underline; }
      </style>
    </head>
    <body class="container mt-4">
      <h1>Login to Dashboard</h1>
      <form method="post" action="/schwertfisch">
        <div class="mb-3">
          <label class="form-label">Username:</label>
          <input type="text" name="username" class="form-control">
        </div>
        <div class="mb-3">
          <label class="form-label">Password:</label>
          <input type="password" name="password" class="form-control">
        </div>
        <button type="submit" class="btn btn-primary">Login</button>
      </form>
    </body>
    </html>
  `);
});
app.post('/schwertfisch', async (req, res) => {
  try {
    await rateLimiter.consume(req.ip); // Rate limit by IP
    const valid = ADMIN_USERNAME && ADMIN_PASSWORD_HASH && req.body.username === ADMIN_USERNAME
      && await bcrypt.compare(String(req.body.password || ''), ADMIN_PASSWORD_HASH);
    if (valid) {
      // New session id on login so a pre-login session cookie can't be reused
      req.session.regenerate(err => {
        if (err) return res.status(500).send('Login error');
        req.session.authenticated = true;
        res.redirect('/dashboard');
      });
    } else {
      res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <title>Error</title>
          <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
          <link href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&display=swap" rel="stylesheet">
          <style>
            body { font-family: 'Open Sans', sans-serif; background-color: #f8f9fa; color: #333; }
            .btn-link { color: #8fb98b; font-weight: 600; }
          </style>
        </head>
        <body class="container mt-4">
          Invalid credentials. <a href="/schwertfisch" class="btn btn-link">Try again</a>
        </body>
        </html>
      `);
    }
  } catch (rejRes) {
    res.status(429).send('Too many attempts. Try again later.');
  }
});
// Dashboard page with tables, drag-drop, editing, Bootstrap
app.get('/dashboard', isAuthenticated, async (req, res) => {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const newsData = await News.find().sort({ lastUpdated: -1 });
    const faqData = await Faq.find().sort({ lastUpdated: -1 });
    const formsData = await Form.find().sort({ lastUpdated: -1 });
    const classesData = await Class.find().sort({ lastUpdated: -1 });
    const alertData = await Alert.findOne() || { title: '', content: '', color: 'warning', active: false, orientation: 'top', enableTitle: true, enableContent: true };
    console.log('Retrieved news for dashboard:', newsData.length);
    console.log('Retrieved FAQs for dashboard:', faqData.length);
    console.log('Retrieved forms for dashboard:', formsData.length);
    console.log('Retrieved classes for dashboard:', classesData.length);
    console.log('Retrieved alert for dashboard:', alertData ? 'Yes' : 'No');
    const contentData = {
      links: await Link.find().sort({ order: 1 }),
      services: await Service.find().sort({ order: 1 }),
      meetings: await Meeting.find().sort({ order: 1 })
    };
    const aboutSetting = await Setting.findOne({ key: 'about' });
    const analytics = await getAnalytics();
    const storedFiles = await storedFormFiles();
    formsData.forEach(f => { f._doc.fileMissing = !f.filename || !storedFiles.has(f.filename); });
    let html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Dashboard</title>
      <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
      <link href="https://cdn.jsdelivr.net/npm/bootstrap-icons@1.10.0/font/bootstrap-icons.css" rel="stylesheet">
      <link href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&display=swap" rel="stylesheet">
      <style>
body { font-family: 'Open Sans', sans-serif; background-color: #f8f9fa; color: #333; padding-top: 70px; }
        .navbar { background-color: #001f3f; }
        .navbar-brand { color: white; font-weight: 700; font-size: 1.5rem; }
        .nav-link { color: white; font-weight: 600; }
        .table { background-color: white; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,0.1); }
        .btn-success { background-color: #8fb98b; border-color: #8fb98b; border-radius: 20px; font-weight: 600; color: white; }
        .btn-primary { background-color: #001f3f; border-color: #001f3f; border-radius: 20px; font-weight: 600; color: white; }
        .btn-danger { background-color: #dc3545; border-color: #dc3545; border-radius: 20px; font-weight: 600; color: white; }
        .btn-secondary { background-color: #6c757d; border-color: #6c757d; border-radius: 20px; font-weight: 600; color: white; }
        tbody tr:hover { cursor: grab; background-color: #e9ecef; }
        .editing input { width: 100%; }
        h1, h2 { color: #001f3f; font-weight: 700; }
        .bi { font-weight: bold; font-size: 1.2rem; } // Bold icons
@media (max-width: 576px) {
  .form-control { font-size: 1rem; }
  .btn-sm { font-size: 0.875rem; }
  h2 { font-size: 1.5rem; }
}
.dimmed { opacity: 0.5; }
.tab-content { display: none; }
.tab-content.active { display: block; }
@media (max-width: 991px) {
  .navbar-collapse {
    position: relative;
    height: auto !important;
    background-color: #001f3f; /* Matches navbar bg for consistency */
  }
}
      </style>
    </head>
    <body>
      <nav class="navbar navbar-expand-lg navbar-dark fixed-top">
        <div class="container-fluid">
          <a class="navbar-brand" href="#">Dashboard</a>
          <button class="navbar-toggler" type="button" data-bs-toggle="collapse" data-bs-target="#navbarNav" aria-controls="navbarNav" aria-expanded="false" aria-label="Toggle navigation">
            <span class="navbar-toggler-icon"></span>
          </button>
          <div class="collapse navbar-collapse" id="navbarNav">
            <ul class="navbar-nav ms-auto">
              <li class="nav-item"><a class="nav-link" href="#" onclick="showTab('sections')">Sections</a></li>
              <li class="nav-item"><a class="nav-link" href="#" onclick="showTab('content')">Site Content</a></li>
              <li class="nav-item"><a class="nav-link" href="#" onclick="showTab('classes')">Classes</a></li>
              <li class="nav-item"><a class="nav-link" href="#" onclick="showTab('analytics')">Analytics</a></li>
            </ul>
          </div>
        </div>
      </nav>
      <div class="container mt-4">
        <div id="sections-tab" class="tab-content active">
          <!-- Home Page Alert Section -->
          <h2>Home Page Alert</h2>
          <div class="card mb-4">
            <div class="card-body">
              <div class="form-group mb-3 d-flex align-items-center">
                <label for="alert-title" class="me-2">Title</label>
                <div id="alert-title-switch" class="form-check form-switch me-2">
                  <input class="form-check-input" type="checkbox" id="alert-enable-title" ${alertData.enableTitle ? 'checked' : ''}>
                </div>
                <input type="text" id="alert-title" class="form-control" value="${esc(alertData.title)}">
              </div>
              <div class="form-group mb-3 d-flex align-items-center">
                <label for="alert-content" class="me-2">Content</label>
                <div id="alert-content-switch" class="form-check form-switch me-2">
                  <input class="form-check-input" type="checkbox" id="alert-enable-content" ${alertData.enableContent ? 'checked' : ''}>
                </div>
                <textarea id="alert-content" class="form-control" rows="3">${esc(alertData.content)}</textarea>
              </div>
              <div class="form-group mb-3">
                <label for="alert-color">Color</label>
                <select id="alert-color" class="form-control">
                  <option value="danger" ${alertData.color === 'danger' ? 'selected' : ''}>Red</option>
                  <option value="warning" ${alertData.color === 'warning' ? 'selected' : ''}>Yellow</option>
                  <option value="success" ${alertData.color === 'success' ? 'selected' : ''}>Green</option>
                  <option value="light" ${alertData.color === 'light' ? 'selected' : ''}>White</option>
                </select>
              </div>
              <div class="form-group mb-3">
                <label for="alert-orientation">Orientation</label>
                <select id="alert-orientation" class="form-control">
                  <option value="top" ${alertData.orientation === 'top' ? 'selected' : ''}>Top</option>
                  <option value="bottom" ${alertData.orientation === 'bottom' ? 'selected' : ''}>Bottom</option>
                </select>
              </div>
              <div class="form-group mb-3">
                <label for="alert-active">Active</label>
                <div class="form-check form-switch">
                  <input class="form-check-input" type="checkbox" id="alert-active" ${alertData.active ? 'checked' : ''}>
                </div>
              </div>
            </div>
          </div>
          <!-- News Section -->
          <h2>News</h2>
          <div class="table-responsive">
  <table id="news-table" class="table table-striped">
            <thead>
              <tr>
                <th>Title</th>
                <th>Content</th>
                <th>Last Updated</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="news-tbody"></tbody>
          </table>
          </div>
          <div class="row mb-3">
            <div class="col"><input id="news-title-add" class="form-control" placeholder="Title"></div>
            <div class="col"><input id="news-content-add" class="form-control" placeholder="Content"></div>
            <div class="col"></div>
            <div class="col-auto"><button onclick="addItem('news')" class="btn btn-success"><i class="bi bi-plus-circle"></i></button></div>
          </div>
          <!-- FAQ Section -->
          <h2>FAQ</h2>
          <div class="table-responsive">
  <table id="faq-table" class="table table-striped">
            <thead>
              <tr>
                <th>Title</th>
                <th>Content</th>
                <th>Last Updated</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="faq-tbody"></tbody>
          </table>
          </div>
          <div class="row mb-3">
            <div class="col"><input id="faq-title-add" class="form-control" placeholder="Title"></div>
            <div class="col"><input id="faq-content-add" class="form-control" placeholder="Content"></div>
            <div class="col"></div>
            <div class="col-auto"><button onclick="addItem('faq')" class="btn btn-success"><i class="bi bi-plus-circle"></i></button></div>
          </div>
          <!-- Forms Section -->
          <h2>Forms<span class="ms-2" data-bs-toggle="tooltip" data-bs-title="Supports PDF and Excel (.xls, .xlsx) files"><i class="bi bi-question-circle" style="font-size: 0.8rem; color: black;"></i></span></h2>
          <div class="table-responsive">
           <table id="forms-table" class="table table-striped">
            <thead>
              <tr>
                <th>Title</th>
                <th>Content</th>
                <th>Last Updated</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="forms-tbody"></tbody>
          </table>
          </div>
          <div class="row mb-3">
            <div class="col"><input id="forms-title-add" class="form-control" placeholder="Title"></div>
            <div class="col"><input id="forms-content-add" class="form-control" placeholder="Content"></div>
            <div class="col"><input id="forms-file-add" type="file" class="form-control"></div>
            <div class="col"></div>
            <div class="col-auto"><button onclick="addItem('forms')" class="btn btn-success"><i class="bi bi-plus-circle"></i></button></div>
          </div>
        </div>
        <div id="content-tab" class="tab-content">
          <p class="text-muted">Changes here show on the public site right away. Plain text only: email addresses, web addresses (starting with www. or https://) and phone numbers like 951-409-3081 become links automatically. Leave a blank line to start a new paragraph.</p>
          <h2>About Page</h2>
          <div class="card mb-4">
            <div class="card-body">
              <textarea id="about-text" class="form-control mb-2" rows="12">${esc(aboutSetting ? aboutSetting.value : '')}</textarea>
              <button class="btn btn-success btn-sm" onclick="saveAbout()"><i class="bi bi-check-circle"></i> Save About Text</button>
            </div>
          </div>
          <h2>Book A Meeting Options</h2>
          <p class="text-muted">These appear in the Book A Meeting window, and the existing-client ones also on the Existing Clients page.</p>
          <div id="content-meetings" class="mb-4"></div>
          <h2>Services</h2>
          <div id="content-services" class="mb-4"></div>
          <h2>Links</h2>
          <div id="content-links" class="mb-4"></div>
        </div>
        <div id="classes-tab" class="tab-content">
          <!-- Classes Section -->
          <h2>Classes</h2>
          <div class="table-responsive">
  <table id="classes-table" class="table table-striped">
            <thead>
              <tr>
                <th>Title</th>
                <th>Content</th>
                <th>Active</th>
                <th>Last Updated</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="classes-tbody"></tbody>
          </table>
          </div>
          <div class="row mb-3">
            <div class="col"><input id="classes-title-add" class="form-control" placeholder="Title"></div>
            <div class="col"><input id="classes-content-add" class="form-control" placeholder="Content"></div>
            <div class="col-auto">
              <div class="form-check form-switch">
                <input class="form-check-input" type="checkbox" id="classes-active-add">
                <label class="form-check-label" for="classes-active-add">Active</label>
              </div>
            </div>
            <div class="col"></div>
            <div class="col-auto"><button onclick="addItem('classes')" class="btn btn-success"><i class="bi bi-plus-circle"></i></button></div>
          </div>
          <h2>Rosters</h2>
          <div class="row">
            ${classesData.map(c => `
              <div class="col-12 mb-3">
                <div class="card">
                  <div class="card-header" style="background-color: ${c.active ? '#28a745' : '#dc3545'}; color: white;"><strong>Roster for ${esc(c.title)}</strong></div>
                  <div class="card-body">
                    ${c.roster.length > 0 ? `
                      <table class="table table-striped">
                        <thead>
                          <tr>
                            <th>First Name</th>
                            <th>Last Name</th>
                            <th>Email</th>
                            <th>Signup Date</th>
                            <th>Actions</th>
 </tr>
                        </thead>
                        <tbody>
                          ${c.roster.map((r, index) => `
                            <tr>
                              <td>${esc(r.firstName)}</td>
                              <td>${esc(r.lastName)}</td>
                              <td>${esc(r.email)}</td>
                              <td>${formatter.format(new Date(r.date))}</td>
                              <td><button class="btn btn-danger btn-sm" onclick="deleteRosterEntry('${c._id}', ${index})"><i class="bi bi-trash"></i></button></td>
  </tr>
                          `).join('')}
                        </tbody>
                      </table>
                      <div class="d-flex justify-content-end mt-2">
                        <button class="btn btn-secondary btn-sm me-2" title="Copy emails to clipboard" onclick="copyEmails('${c._id}')"><i class="bi bi-envelope"></i></button>
                        <button class="btn btn-secondary btn-sm me-2" title="Copy roster to clipboard" onclick="copyRoster('${c._id}')"><i class="bi bi-clipboard"></i></button>
                        <button class="btn btn-secondary btn-sm" title="Export roster to CSV" onclick="exportToCSV('${c._id}')"><i class="bi bi-download"></i></button>
                      </div>
                    ` : '<p>No signups yet.</p>'}
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
        <div id="analytics-tab" class="tab-content">
          <h2>Analytics</h2>
          <p class="text-muted">Counts from the public site. Page views skip known bots and search crawlers.</p>
          <div class="table-responsive">
            <table class="table">
              <thead><tr><th style="width: 55%">Activity</th><th class="text-end">Last 7 days</th><th class="text-end">Last 30 days</th><th class="text-end">All time</th></tr></thead>
              <tbody>
                ${analytics.summary.map(r => `<tr><td>${esc(r.name)}</td><td class="text-end">${r.d7}</td><td class="text-end">${r.d30}</td><td class="text-end">${r.all}</td></tr>`).join('')}
              </tbody>
            </table>
          </div>
          ${analytics.details.map(d => `
          <h3 class="h5 mt-4">${esc(d.name)}</h3>
          ${d.rows.length ? `
          <div class="table-responsive">
            <table class="table table-sm">
              <thead><tr><th style="width: 55%"></th><th class="text-end">Last 7 days</th><th class="text-end">Last 30 days</th><th class="text-end">All time</th></tr></thead>
              <tbody>
                ${d.rows.map(r => `<tr><td>${esc(r.label || '(unknown)')}</td><td class="text-end">${r.d7}</td><td class="text-end">${r.d30}</td><td class="text-end">${r.all}</td></tr>`).join('')}
              </tbody>
            </table>
          </div>` : '<p class="text-muted">None yet.</p>'}`).join('')}
        </div>
        <button onclick="saveData()" class="btn btn-primary mt-3"><i class="bi bi-save"></i> Save Changes</button>
        <a href="/" class="btn btn-secondary mt-3"><i class="bi bi-arrow-left-circle"></i> Go to Main</a>
        <a href="/logout" class="btn btn-danger mt-3"><i class="bi bi-box-arrow-right"></i> Logout</a>
      </div>
      <script src="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/js/bootstrap.bundle.min.js"></script>
      <script>
        var initialData = {
          news: ${scriptJson(newsData)},
          faq: ${scriptJson(faqData)},
          forms: ${scriptJson(formsData)},
          classes: ${scriptJson(classesData)},
          alert: ${scriptJson(alertData)}
        };
        var contentData = ${scriptJson(contentData)};
        var localData = JSON.parse(JSON.stringify(initialData));
        var editingRow = null; // Track currently editing row
        function updateTable(section) {
          var tbody = document.getElementById(section + '-tbody');
          tbody.innerHTML = '';
          localData[section].forEach((item, index) => {
            var row = document.createElement('tr');
            row.draggable = true;
            row.dataset.index = index;
            row.dataset.section = section;
            row.dataset.id = item._id;
            if (section === 'classes') {
              row.innerHTML = \`
                <td>\${item.title}</td>
                <td>\${item.content}</td>
                <td>\${item.active ? 'Yes' : 'No'}</td>
                <td>\${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.lastUpdated))}</td>
                <td>
                  <button onclick="editRow(this)" class="btn btn-primary btn-sm"><i class="bi bi-pencil"></i></button>
                  <button onclick="removeItem('\${section}', '\${item._id}')" class="btn btn-danger btn-sm"><i class="bi bi-trash"></i></button>
                </td>
              \`;
            } else if (section === 'forms') {
              row.innerHTML = \`
                <td>\${item.title}\${item.fileMissing ? '<br><span class="badge bg-danger">File missing: upload it again</span>' : ''}</td>
                <td>\${item.content}</td>
                <td>\${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.lastUpdated))}</td>
                <td>
                  <button onclick="editRow(this)" class="btn btn-primary btn-sm"><i class="bi bi-pencil"></i></button>
                  <button onclick="replaceFormFile('\${item._id}')" class="btn btn-secondary btn-sm" title="Upload a new file for this form"><i class="bi bi-upload"></i></button>
                  <button onclick="removeItem('\${section}', '\${item._id}')" class="btn btn-danger btn-sm"><i class="bi bi-trash"></i></button>
                </td>
              \`;
            } else {
              row.innerHTML = \`
                <td>\${item.title}</td>
                <td>\${item.content}</td>
                <td>\${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.lastUpdated))}</td>
                <td>
                  <button onclick="editRow(this)" class="btn btn-primary btn-sm"><i class="bi bi-pencil"></i></button>
                  <button onclick="removeItem('\${section}', '\${item._id}')" class="btn btn-danger btn-sm"><i class="bi bi-trash"></i></button>
                </td>
              \`;
            }
            tbody.appendChild(row);
          });
          addDragListeners(section);
        }
        function addDragListeners(section) {
          var tbody = document.getElementById(section + '-tbody');
          tbody.addEventListener('dragstart', (e) => {
            e.dataTransfer.setData('text/plain', e.target.dataset.index + ',' + e.target.dataset.section);
            e.target.classList.add('dragging');
          });
          tbody.addEventListener('dragover', (e) => {
            e.preventDefault();
            const dragging = document.querySelector('.dragging');
            if (dragging && dragging.parentNode === tbody) {
              const afterElement = getDragAfterElement(tbody, e.clientY);
              if (afterElement == null) {
                tbody.appendChild(dragging);
              } else {
                tbody.insertBefore(dragging, afterElement);
              }
            }
          });
          tbody.addEventListener('drop', (e) => {
            e.preventDefault();
            const [fromIndex, fromSection] = e.dataTransfer.getData('text/plain').split(',');
            if (fromSection !== section) return;
            const rows = Array.from(tbody.children);
            const newOrder = rows.map(row => localData[section][row.dataset.index]._id);
            fetch('/reorder', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ section, order: newOrder })
            }).then(() => {
              localData[section] = rows.map(row => localData[section][row.dataset.index]);
              updateTable(section);
            });
          });
          tbody.addEventListener('dragend', (e) => {
            e.target.classList.remove('dragging');
          });
        }
        function getDragAfterElement(container, y) {
          const draggableElements = [...container.querySelectorAll('tr:not(.dragging)')];
          return draggableElements.reduce((closest, child) => {
            const box = child.getBoundingClientRect();
            const offset = y - box.top - box.height / 2;
            if (offset < 0 && offset > closest.offset) {
              return { offset: offset, element: child };
            } else {
              return closest;
            }
          }, { offset: Number.NEGATIVE_INFINITY }).element;
        }
        function editRow(button) {
          if (editingRow) return; // Only one edit at a time
          var row = button.parentNode.parentNode;
          editingRow = row;
          var cells = row.cells;
          var section = row.dataset.section;
          var index = parseInt(row.dataset.index);
          var item = localData[section][index];
          cells[0].innerHTML = '<input type="text" class="form-control">';
          cells[1].innerHTML = '<input type="text" class="form-control">';
          cells[0].querySelector('input').value = item.title || '';
          cells[1].querySelector('input').value = item.content || '';
          if (section === 'classes') {
            cells[2].innerHTML = \`<div class="form-check form-switch"><input class="form-check-input" type="checkbox" \${item.active ? 'checked' : ''}></div>\`;
            cells[3].innerHTML = \`\${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.lastUpdated))}\`;
            cells[4].innerHTML = \`
              <button onclick="saveEdit(this)" class="btn btn-success btn-sm"><i class="bi bi-check-circle"></i></button>
              <button onclick="cancelEdit(this)" class="btn btn-secondary btn-sm"><i class="bi bi-x-circle"></i></button>
              <button onclick="removeItem('\${section}', '\${item._id}')" class="btn btn-danger btn-sm"><i class="bi bi-trash"></i></button>
            \`;
          } else {
            // Last updated remains
            cells[3].innerHTML = \`
              <button onclick="saveEdit(this)" class="btn btn-success btn-sm"><i class="bi bi-check-circle"></i></button>
              <button onclick="cancelEdit(this)" class="btn btn-secondary btn-sm"><i class="bi bi-x-circle"></i></button>
              <button onclick="removeItem('\${section}', '\${item._id}')" class="btn btn-danger btn-sm"><i class="bi bi-trash"></i></button>
            \`;
          }
          row.draggable = false; // Disable drag while editing
        }
        function saveEdit(button) {
          var row = button.parentNode.parentNode;
          var section = row.dataset.section;
          var id = row.dataset.id;
          var titleInput = row.cells[0].querySelector('input');
          var contentInput = row.cells[1].querySelector('input');
          var updateData = {
            title: titleInput.value.trim(),
            content: contentInput.value.trim(),
            lastUpdated: new Date().toISOString()
          };
          if (section === 'classes') {
            var activeInput = row.cells[2].querySelector('input');
            updateData.active = activeInput.checked;
          }
          fetch('/update-item', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ section, id, updateData })
          }).then(response => {
            if (response.ok) {
              localStorage.setItem('savedTab', document.querySelector('.tab-content.active').id.replace('-tab', ''));
              location.reload(); // Reload to refresh localData
            } else {
              alert('Error saving edit');
            }
          });
        }
        function cancelEdit(button) {
          var row = button.parentNode.parentNode;
          var section = row.dataset.section;
          editingRow = null;
          updateTable(section);
        }
        function deleteRosterEntry(classId, rosterIndex) {
  if (confirm('Delete this roster entry?')) {
    const classIndex = localData.classes.findIndex(c => c._id === classId);
    if (classIndex !== -1) {
      const updatedRoster = [...localData.classes[classIndex].roster];
      updatedRoster.splice(rosterIndex, 1);
      const updateData = { roster: updatedRoster };
      fetch('/update-item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ section: 'classes', id: classId, updateData })
      }).then(response => {
        if (response.ok) {
          localData.classes[classIndex].roster = updatedRoster;
          alert('Roster entry deleted!');
          localStorage.setItem('savedTab', 'classes');
          location.reload(); // Or dynamically update table without reload if preferred
        } else {
          alert('Delete failed');
        }
      }).catch(err => {
        console.error('Error deleting roster entry:', err);
        alert('Error deleting');
      });
    }
  }
}
function addItem(section) {
          if (section === 'forms') {
            var title = document.getElementById('forms-title-add').value.trim();
            var content = document.getElementById('forms-content-add').value.trim();
            var fileInput = document.getElementById('forms-file-add');
            if (title && content && fileInput.files[0]) {
              var formData = new FormData();
              formData.append('title', title);
              formData.append('content', content);
              formData.append('formFile', fileInput.files[0]);
              fetch('/upload-form', {
                method: 'POST',
                body: formData
              }).then(response => response.json()).then(newItem => {
                localData.forms.push(newItem);
                updateTable('forms');
                document.getElementById('forms-title-add').value = '';
                document.getElementById('forms-content-add').value = '';
                fileInput.value = '';
              }).catch(err => alert('Error uploading form'));
              return;
            } else {
              alert('All fields and file required for forms');
              return;
            }
          } else if (section === 'classes') {
            var titleInput = document.getElementById(section + '-title-add');
            var contentInput = document.getElementById(section + '-content-add');
            var activeInput = document.getElementById(section + '-active-add');
            if (titleInput.value.trim() && contentInput.value.trim()) {
              const newItem = {
                title: titleInput.value.trim(),
                content: contentInput.value.trim(),
                lastUpdated: new Date().toISOString(),
                active: activeInput.checked,
                roster: []
              };
              fetch('/add-item', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ section, newItem })
              }).then(response => {
                if (response.ok) {
                  localStorage.setItem('savedTab', 'classes');
                  location.reload();
                } else {
                  alert('Error adding item');
                }
              });
            }
            return;
          }
          // Original add for other sections
          var titleInput = document.getElementById(section + '-title-add');
          var contentInput = document.getElementById(section + '-content-add');
          if (titleInput.value.trim() && contentInput.value.trim()) {
            const newItem = {
              title: titleInput.value.trim(),
              content: contentInput.value.trim(),
              lastUpdated: new Date().toISOString()
            };
            fetch('/add-item', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ section, newItem })
            }).then(response => {
              if (response.ok) {
                localStorage.setItem('savedTab', 'sections');
                location.reload();
              } else {
                alert('Error adding item');
              }
            });
          }
        }
        // Upload a new file for an existing form, keeping its title and description
        function replaceFormFile(id) {
          var input = document.createElement('input');
          input.type = 'file';
          input.accept = '.pdf,.xls,.xlsx';
          input.onchange = function () {
            if (!input.files[0]) return;
            var formData = new FormData();
            formData.append('id', id);
            formData.append('formFile', input.files[0]);
            fetch('/upload-form', { method: 'POST', body: formData })
              .then(function (r) { return r.json().then(function (body) { if (!r.ok) throw new Error(body.error || 'Upload failed'); }); })
              .then(function () { localStorage.setItem('savedTab', 'sections'); location.reload(); })
              .catch(function (err) { alert('Error uploading file: ' + err.message); });
          };
          input.click();
        }
        function removeItem(section, id) {
          fetch('/delete-item', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ section, id })
          }).then(response => {
            if (response.ok) {
              localStorage.setItem('savedTab', document.querySelector('.tab-content.active').id.replace('-tab', ''));
              location.reload();
            } else {
              alert('Error deleting item');
            }
          });
        }
        // Turning on Title or Content also turns the alert on; loading the page or flipping Active itself changes nothing
        function updateAlertActive(event) {
          const autoActivate = event && event.target.id !== 'alert-active' && event.target.checked;
          const enableTitle = document.getElementById('alert-enable-title').checked;
          const enableContent = document.getElementById('alert-enable-content').checked;
          const activeSwitch = document.getElementById('alert-active');
          const titleSwitchDiv = document.getElementById('alert-title-switch');
          const contentSwitchDiv = document.getElementById('alert-content-switch');
          if (!enableTitle && !enableContent) {
            activeSwitch.checked = false;
            activeSwitch.disabled = true;
          } else {
            activeSwitch.disabled = false;
            if (autoActivate) {
              activeSwitch.checked = true;
            }
          }
          if (!activeSwitch.checked) {
            titleSwitchDiv.classList.add('dimmed');
            contentSwitchDiv.classList.add('dimmed');
          } else {
            titleSwitchDiv.classList.remove('dimmed');
            contentSwitchDiv.classList.remove('dimmed');
          }
        }
        function saveData() {
          const alertUpdate = {
            title: document.getElementById('alert-title').value.trim(),
            content: document.getElementById('alert-content').value.trim(),
            color: document.getElementById('alert-color').value,
            orientation: document.getElementById('alert-orientation').value,
            enableTitle: document.getElementById('alert-enable-title').checked,
            enableContent: document.getElementById('alert-enable-content').checked,
            active: document.getElementById('alert-active').checked
          };
          fetch('/save-alert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(alertUpdate)
          }).then(response => {
            if (response.ok) {
              alert('Changes saved!');
            } else {
              alert('Error saving changes.');
            }
          });
        }
        function showTab(tab) {
          document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
          document.getElementById(tab + '-tab').classList.add('active');
          const collapse = document.querySelector('.navbar-collapse');
          if (collapse.classList.contains('show')) {
            new bootstrap.Collapse(collapse).hide();
          }
        }
function copyEmails(classId) {
  const cls = localData.classes.find(c => c._id === classId);
  if (cls && cls.roster.length > 0) {
    const emails = cls.roster.map(r => r.email).join('; ');
    navigator.clipboard.writeText(emails).then(() => alert('Emails copied to clipboard!')).catch(() => alert('Failed to copy'));
  } else {
    alert('No roster entries');
  }
}
function copyRoster(classId) {
  const cls = localData.classes.find(c => c._id === classId);
  if (cls && cls.roster.length > 0) {
    const tsv = ['First Name\tLast Name\tEmail\tSignup Date'].concat(cls.roster.map(r => \`\${r.firstName}\t\${r.lastName}\t\${r.email}\t\${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(r.date))}\`)).join('\\n');
    navigator.clipboard.writeText(tsv).then(() => alert('Roster copied to clipboard as TSV!')).catch(() => alert('Failed to copy'));
  } else {
    alert('No roster entries');
  }
}
function exportToCSV(classId) {
  const cls = localData.classes.find(c => c._id === classId);
  if (cls && cls.roster.length > 0) {
    const title = cls.title.replace(/[^\\w\\- ]+/g, '');
    const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const csv = ['First Name,Last Name,Email,Signup Date'].concat(cls.roster.map(r => [r.firstName, r.lastName, r.email, new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(r.date))].map(q).join(','))).join('\\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = \`\${title}.csv\`;
    a.click();
    URL.revokeObjectURL(url);
  } else {
    alert('No roster entries');
  }
}
        // Site Content tab: ordered lists of plain-text items
        var CONTENT_SECTIONS = {
          meetings: [['title', 'Meeting name', 'text'], ['content', 'Short description', 'text'], ['url', 'Calendly link', 'text'], ['audience', 'Shown under', 'audience']],
          services: [['title', 'Title', 'text'], ['content', 'Description', 'textarea']],
          links: [['title', 'Heading', 'text'], ['content', 'Details (one per line)', 'textarea']]
        };
        function contentField(field, value) {
          var wrap = document.createElement('div');
          wrap.className = 'mb-2';
          var label = document.createElement('label');
          label.className = 'form-label small mb-1';
          label.textContent = field[1];
          var input;
          if (field[2] === 'textarea') {
            input = document.createElement('textarea');
            input.rows = 4;
          } else if (field[2] === 'audience') {
            input = document.createElement('select');
            [['new', 'New clients'], ['existing', 'Existing clients']].forEach(function (o) {
              var opt = document.createElement('option');
              opt.value = o[0];
              opt.textContent = o[1];
              input.appendChild(opt);
            });
          } else {
            input = document.createElement('input');
            input.type = 'text';
          }
          input.className = field[2] === 'audience' ? 'form-select' : 'form-control';
          input.dataset.field = field[0];
          input.value = value || (field[2] === 'audience' ? 'existing' : '');
          wrap.appendChild(label);
          wrap.appendChild(input);
          return wrap;
        }
        function contentButton(cls, icon, title, onClick) {
          var b = document.createElement('button');
          b.className = 'btn btn-sm me-1 ' + cls;
          b.title = title;
          b.innerHTML = '<i class="bi ' + icon + '"></i>';
          b.onclick = onClick;
          return b;
        }
        function readFields(card) {
          var data = {};
          card.querySelectorAll('[data-field]').forEach(function (el) { data[el.dataset.field] = el.value.trim(); });
          return data;
        }
        function postJson(url, body) {
          return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function (r) { if (!r.ok) throw new Error(); return r; });
        }
        function reloadOnContent() {
          localStorage.setItem('savedTab', 'content');
          location.reload();
        }
        function renderContent(section) {
          var box = document.getElementById('content-' + section);
          box.innerHTML = '';
          var items = contentData[section];
          items.forEach(function (item, i) {
            var card = document.createElement('div');
            card.className = 'card mb-2';
            var body = document.createElement('div');
            body.className = 'card-body';
            CONTENT_SECTIONS[section].forEach(function (f) { body.appendChild(contentField(f, item[f[0]])); });
            var actions = document.createElement('div');
            actions.appendChild(contentButton('btn-success', 'bi-check-circle', 'Save', function () {
              postJson('/update-item', { section: section, id: item._id, updateData: readFields(card) })
                .then(function () { Object.assign(item, readFields(card)); alert('Saved!'); })
                .catch(function () { alert('Error saving'); });
            }));
            if (i > 0) actions.appendChild(contentButton('btn-secondary', 'bi-arrow-up', 'Move up', function () { moveContent(section, i, -1); }));
            if (i < items.length - 1) actions.appendChild(contentButton('btn-secondary', 'bi-arrow-down', 'Move down', function () { moveContent(section, i, 1); }));
            actions.appendChild(contentButton('btn-danger', 'bi-trash', 'Delete', function () {
              if (!confirm('Delete "' + (item.title || 'this item') + '"?')) return;
              postJson('/delete-item', { section: section, id: item._id }).then(reloadOnContent).catch(function () { alert('Error deleting'); });
            }));
            body.appendChild(actions);
            card.appendChild(body);
            box.appendChild(card);
          });
          var add = document.createElement('div');
          add.className = 'card mb-2 border-success';
          var addBody = document.createElement('div');
          addBody.className = 'card-body';
          var heading = document.createElement('strong');
          heading.textContent = 'Add new';
          addBody.appendChild(heading);
          CONTENT_SECTIONS[section].forEach(function (f) { addBody.appendChild(contentField(f, '')); });
          addBody.appendChild(contentButton('btn-success', 'bi-plus-circle', 'Add', function () {
            var newItem = readFields(add);
            if (!newItem.title) { alert('Please fill in the first field.'); return; }
            newItem.order = items.length;
            postJson('/add-item', { section: section, newItem: newItem }).then(reloadOnContent).catch(function () { alert('Error adding'); });
          }));
          add.appendChild(addBody);
          box.appendChild(add);
        }
        function moveContent(section, index, delta) {
          var items = contentData[section];
          var moved = items.splice(index, 1)[0];
          items.splice(index + delta, 0, moved);
          postJson('/reorder', { section: section, order: items.map(function (it) { return it._id; }) })
            .then(function () { renderContent(section); })
            .catch(function () { alert('Error reordering'); reloadOnContent(); });
        }
        function saveAbout() {
          postJson('/save-setting', { key: 'about', value: document.getElementById('about-text').value })
            .then(function () { alert('About text saved!'); })
            .catch(function () { alert('Error saving'); });
        }
        // Initialize tables
        updateTable('news');
        updateTable('faq');
        updateTable('forms');
        updateTable('classes');
        Object.keys(CONTENT_SECTIONS).forEach(renderContent);
        var tooltipTriggerList = [].slice.call(document.querySelectorAll('[data-bs-toggle="tooltip"]'))
        var tooltipList = tooltipTriggerList.map(function (tooltipTriggerEl) {
          return new bootstrap.Tooltip(tooltipTriggerEl)
        })
        document.getElementById('alert-enable-title').addEventListener('change', updateAlertActive);
        document.getElementById('alert-enable-content').addEventListener('change', updateAlertActive);
        document.getElementById('alert-active').addEventListener('change', updateAlertActive);
updateAlertActive();
        const savedTab = localStorage.getItem('savedTab');
        if (savedTab) {
          showTab(savedTab);
          localStorage.removeItem('savedTab');
        }
      </script>
        </body>
    </html>
  `;
    res.send(html);
  } catch (err) {
    console.error('Error rendering dashboard:', err);
    res.status(500).send('Server error');
  }
});
// Add item endpoint
app.post('/add-item', isAuthenticated, async (req, res) => {
  const { section, newItem } = req.body;
  const model = MODELS[section];
  // Forms are added through /upload-form with their file
  if (!model || section === 'forms') return res.status(400).send('Invalid section');
  try {
    const created = await model.create(newItem);
    console.log(`Added item to ${section}:`, created._id);
    res.send('OK');
  } catch (err) {
    console.error('Error adding item:', err);
    res.status(500).send('Error');
  }
});
// Update item endpoint
app.post('/update-item', isAuthenticated, async (req, res) => {
  const { section, id, updateData } = req.body;
  const model = MODELS[section];
  if (!model) return res.status(400).send('Invalid section');
  try {
    await model.findByIdAndUpdate(id, updateData, { new: true, runValidators: true });
    console.log(`Updated item in ${section}:`, id);
    res.send('OK');
  } catch (err) {
    console.error('Error updating item:', err);
    res.status(500).send('Error');
  }
});
// Delete item endpoint
app.post('/delete-item', isAuthenticated, async (req, res) => {
  const { section, id } = req.body;
  const model = MODELS[section];
  if (!model) return res.status(400).send('Invalid section');
  try {
    if (section === 'forms') {
      const form = await Form.findById(id);
      if (form && form.filename) {
        try {
          await deleteFormFile(form.filename);
          console.log('Deleted file:', form.filename);
        } catch (fileErr) {
          console.error('Error deleting file:', fileErr);
        }
      }
    }
    await model.findByIdAndDelete(id);
    console.log(`Deleted item from ${section}:`, id);
    res.send('OK');
  } catch (err) {
    console.error('Error deleting item:', err);
    res.status(500).send('Error');
  }
});
// Reorder endpoint. Only the Site Content lists store an order; News, FAQ, Forms and Classes are listed newest first.
app.post('/reorder', isAuthenticated, async (req, res) => {
  const { section, order } = req.body;
  if (!MODELS[section]) return res.status(400).send('Invalid section');
  if (!ORDERED_SECTIONS.includes(section)) return res.send('OK');
  if (!Array.isArray(order)) return res.status(400).send('Invalid order');
  try {
    await MODELS[section].bulkWrite(order.map((id, index) => ({
      updateOne: { filter: { _id: id }, update: { $set: { order: index } } }
    })));
    res.send('OK');
  } catch (err) {
    console.error('Error reordering:', err);
    res.status(500).send('Error');
  }
});
// Save a single text block (About page)
app.post('/save-setting', isAuthenticated, async (req, res) => {
  const { key, value } = req.body;
  if (key !== 'about' || typeof value !== 'string') return res.status(400).send('Invalid setting');
  try {
    await Setting.updateOne({ key }, { $set: { value } }, { upsert: true });
    console.log('Saved setting:', key);
    res.send('OK');
  } catch (err) {
    console.error('Error saving setting:', err);
    res.status(500).send('Error');
  }
});
// Counts for the dashboard's Analytics tab
async function getAnalytics() {
  const names = {
    page_view: 'Home page visits',
    book_open: 'Book A Meeting window opened',
    book_click: 'Meeting booking links clicked',
    contact_submit: 'Contact form messages',
    class_signup: 'Class signups',
    form_download: 'Form download clicks'
  };
  const day = 24 * 60 * 60 * 1000;
  const since7 = new Date(Date.now() - 7 * day);
  const since30 = new Date(Date.now() - 30 * day);
  let rows = [];
  try {
    rows = await Event.aggregate([
      { $group: {
        _id: { type: '$type', label: '$label' },
        all: { $sum: 1 },
        d30: { $sum: { $cond: [{ $gte: ['$at', since30] }, 1, 0] } },
        d7: { $sum: { $cond: [{ $gte: ['$at', since7] }, 1, 0] } }
      } }
    ]);
  } catch (err) {
    console.error('Error loading analytics:', err);
  }
  const ofType = type => rows.filter(r => r._id.type === type);
  const total = (list, key) => list.reduce((sum, r) => sum + r[key], 0);
  const summary = Object.entries(names).map(([type, name]) => {
    const list = ofType(type);
    return { name, d7: total(list, 'd7'), d30: total(list, 'd30'), all: total(list, 'all') };
  });
  const details = ['book_click', 'form_download', 'class_signup'].map(type => ({
    name: `${names[type]} by item`,
    rows: ofType(type).map(r => ({ label: r._id.label, d7: r.d7, d30: r.d30, all: r.all })).sort((a, b) => b.all - a.all)
  }));
  return { summary, details };
}
// Save alert endpoint
app.post('/save-alert', isAuthenticated, async (req, res) => {
  try {
    const update = req.body;
    let alert = await Alert.findOne();
    if (!alert) {
      alert = new Alert(update);
      await alert.save();
    } else {
      await Alert.updateOne({}, update);
    }
    console.log('Saved alert');
    res.send('OK');
  } catch (err) {
    console.error('Error saving alert:', err);
    res.status(500).send('Error');
  }
});
// Upload form endpoint: a new form, or with "id" a replacement file for an existing one
app.post('/upload-form', isAuthenticated, (req, res) => {
  upload.single('formFile')(req, res, async function (err) {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) return res.status(400).json({ error: 'No file received' });
    try {
      if (req.body.id) {
        const form = await Form.findById(req.body.id);
        if (!form) return res.status(404).json({ error: 'Form not found' });
        const oldFilename = form.filename;
        form.filename = await storeFormFile(req.file);
        form.lastUpdated = new Date();
        await form.save();
        if (oldFilename) await deleteFormFile(oldFilename).catch(e => console.error('Error deleting old file:', e));
        console.log('Replaced file for form:', form._id);
        return res.json(form);
      }
      const newItem = {
        title: req.body.title,
        content: req.body.content,
        lastUpdated: new Date(),
        filename: await storeFormFile(req.file)
      };
      const created = await Form.create(newItem);
      console.log('Uploaded form:', created._id);
      res.json(created);
    } catch (e) {
      console.error('Upload failed:', e);
      res.status(500).json({ error: 'Upload failed: ' + e.message });
    }
  });
});
// Check verified endpoint
app.get('/check-verified', (req, res) => {
  res.json({ verified: req.session.captchaVerified || req.session.authenticated });
});
// Verify CAPTCHA endpoint
app.post('/verify-captcha', async (req, res) => {
  const token = req.body.token;
  if (!token || !RECAPTCHA_SECRET) return res.status(400).send('CAPTCHA failed');
  try {
    const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: RECAPTCHA_SECRET, response: token, remoteip: req.ip })
    });
    const data = await response.json();
    if (data.success) {
      req.session.captchaVerified = true;
      res.send('OK');
    } else {
      res.status(400).send('CAPTCHA failed');
    }
  } catch (err) {
    console.error('CAPTCHA verification error:', err);
    res.status(502).send('CAPTCHA check unavailable, please try again');
  }
});
// Analytics pings from the public page
app.post('/track', async (req, res) => {
  const { type, label } = req.body || {};
  if (!CLIENT_EVENTS.includes(type) || BOT_UA.test(req.get('user-agent') || '')) return res.status(204).end();
  try {
    await trackLimiter.consume(req.ip);
  } catch (rejRes) {
    return res.status(204).end();
  }
  recordEvent(type, typeof label === 'string' ? label : undefined);
  res.status(204).end();
});
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Signup endpoint
app.post('/signup', async (req, res) => {
  const { classId } = req.body;
  const firstName = String(req.body.firstName || '').trim().slice(0, 100);
  const lastName = String(req.body.lastName || '').trim().slice(0, 100);
  const email = String(req.body.email || '').trim().slice(0, 200);
  if (!firstName || !lastName || !EMAIL_RE.test(email)) return res.status(400).send('Please enter your name and a valid email');
  try {
    await signupLimiter.consume(req.ip);
  } catch (rejRes) {
    return res.status(429).send('Too many signups. Try again later.');
  }
  try {
    const classItem = await Class.findById(classId);
    if (classItem && classItem.active) {
      classItem.roster.push({ firstName, lastName, email, date: new Date() });
      await classItem.save();
      console.log('Added signup to class:', classId);
      recordEvent('class_signup', classItem.title);
      res.send('OK');
      // Let the office know; a failed email doesn't undo the signup
      getMailer().sendMail({
        from: `"J&T Website" <${process.env.EMAIL_USER}>`,
        to: NOTIFY_EMAIL,
        replyTo: email,
        subject: `Class signup: ${firstName} ${lastName} for ${classItem.title}`,
        text: `${firstName} ${lastName} (${email}) signed up for "${classItem.title}".\nThe class now has ${classItem.roster.length} signup(s). See the roster in the dashboard.`,
        html: `<p><strong>${esc(firstName)} ${esc(lastName)}</strong> (${esc(email)}) signed up for <strong>${esc(classItem.title)}</strong>.</p>
               <p>The class now has ${classItem.roster.length} signup(s). See the roster in the dashboard.</p>`
      }).catch(err => console.error('Error sending signup notification:', err));
    } else {
      res.status(404).send('Class not found');
    }
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).send('Error');
  }
});
// Send contact email
app.post('/send-contact', upload.none(), async (req, res) => {
  const field = (name, max) => String(req.body[name] || '').trim().slice(0, max);
  const firstName = field('firstName', 100);
  const lastName = field('lastName', 100);
  const email = field('email', 200);
  const phone = field('phone', 50);
  const message = field('message', 5000);
  if (!firstName || !lastName || !email || !phone) {
    console.log('Contact form missing fields');
    return res.status(400).send('Required fields missing');
  }
  if (!EMAIL_RE.test(email)) return res.status(400).send('Please enter a valid email address');
  try {
    await contactLimiter.consume(req.ip);
  } catch (rejRes) {
    return res.status(429).send('Too many messages. Please call us or try again later.');
  }
  // Sent from our own Gmail account (Gmail rejects or rewrites other senders); Reply goes to the visitor
  const mailOptions = {
    from: `"J&T Website" <${process.env.EMAIL_USER}>`,
    to: NOTIFY_EMAIL,
    replyTo: email,
    subject: `Contact from ${firstName} ${lastName}`,
    text: `Name: ${firstName} ${lastName}\nEmail: ${email}\nPhone: ${phone}\nMessage: ${message || 'No message provided'}`,
    html: `<p><strong>Name:</strong> ${esc(firstName)} ${esc(lastName)}</p>
           <p><strong>Email:</strong> ${esc(email)}</p>
           <p><strong>Phone:</strong> ${esc(phone)}</p>
           <p><strong>Message:</strong> ${esc(message || 'No message provided').replace(/\n/g, '<br>')}</p>`
  };
  try {
    let info = await getMailer().sendMail(mailOptions);
    console.log('Email sent: ' + info.response);
    recordEvent('contact_submit');
    res.send('OK');
  } catch (err) {
    console.error('Error sending email: ', err);
    res.status(500).send('Error sending email');
  }
});
// Logout
app.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/schwertfisch');
});
app.listen(3000, () => {
  console.log('Server running on http://localhost:3000');
});
