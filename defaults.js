// Starting content for the sections editable in the dashboard's Site Content tab.
// Each is copied into its MongoDB collection only when that collection is empty.

const about = `Hello, we're James Beltrame and Tiffiny Trupe, proud owners of J&T Accounting Services, LLC.

James brings over 25 years in the custom home industry as a master tradesman and project manager. During the Great Recession, he leveraged his business degree, completed an H&R Block course, and became a tax preparer. He balanced six tax seasons at Block with his construction work—until our paths crossed.

We met in 2016 at an H&R Block orientation, collaborating occasionally in the same office. By season's end, we launched our own practice from home, building a loyal clientele. In 2017, we opened an office and grew steadily until COVID prompted a shift to remote work. With today's technology, we deliver the same personalized service without in-person meetings. This evolution led us to relocate our practice to Utah, where we now call home. As an IRS Enrolled Agent (EA), James represents taxpayers nationwide across all 50 states.

As for me, Tiffiny, I'm a mom to two amazing boys. I paused my accounting career to raise them and volunteer endlessly at their schools—it felt like I lived there! After my divorce, re-entering the workforce after 13 years was tough; no recent experience meant constant rejections. Spotting an H&R Block class, I thought, "What do I have to lose?" I passed but, due to a management mix-up, started as a Client Service Professional across two offices—where I met James. We connected weekly, and the rest is history. I believe things happen for a reason: that detour let me observe and refine my approach. I'm not one for multitasking chit-chat while crunching numbers—I thrive on focus.

Together, we're a seamless team. I prepare every return; James reviews and we collaborate on solutions. We double-check everything, with James leading on corporate filings and IRS matters. We both love guiding businesses and cheering on our clients' success—because when they thrive, so do we!`;

const services = [
  {
    title: 'Accounting',
    content: 'An accountant is NOT a tax preparer and a tax preparer is NOT an accountant. Fortunately for you, we are both accountants and tax preparers. This is extremely rare. An accountant’s job is to organize all money in and out into the correct categories which in the end needs to balance. Every penny needs to be accounted for and that is what we do. Accounting must be completed before a business tax return can be started. We are QBO (QuickBooks Online) Pro Advisors and can help you set up an account and assist you throughout the year.'
  },
  {
    title: 'Taxes',
    content: 'We prepare and file federal and state tax returns for C Corps, S Corps, Partnerships, Estates and Trusts and individuals. We have legal authority to file in all 50 states and represent tax payers if the need arises. An LLC is either a C Corp, S Corp, Partnership or Sole Proprietorship. It’s very important to know which you have as the filing requirements are very different.'
  },
  {
    title: 'Business Start-Up',
    content: 'Should I start a business? Am I cut out for it? There are big pros and cons to doing this. You must evaluate your personal strengths, weaknesses and family life. If you decide to start a business…. what entity do I choose? Before deciding this PLEASE consult a professional. This is NOT something you can decide watching YouTube or other social media. The internet often leads people to the wrong decision. We will carefully evaluate your situation and advise on the pros and cons of each. Once the decision is made, we will help you set up the entity and guide you through the proper operation.'
  },
  {
    title: 'Business Consulting',
    content: 'As a business owner sometimes, you feel alone. This is where we come in. We help analyze your business, help you make monetary decisions and help you propel forward so you can become successful. We get that you can’t talk to your employees or your family because they don’t understand or don’t have the knowledge or honestly may just have their own agenda.'
  }
];

const meetings = [
  {
    title: 'Free 30-Minute Consultation',
    content: 'Get to know us and see how we can help',
    url: 'https://calendly.com/jandtaccounting/30min',
    audience: 'new'
  },
  {
    title: '30-Minute Tax Meeting (Phone)',
    content: 'For tax clients who would like a meeting by phone',
    url: 'https://calendly.com/jandtaccounting/30-minute-tax-meeting-phone',
    audience: 'existing'
  },
  {
    title: '30-Minute Tax Meeting (Google Meet)',
    content: 'For tax clients who would like a meeting by Google Meet',
    url: 'https://calendly.com/jandtaccounting/30-minute-tax-meeting-video-call',
    audience: 'existing'
  },
  {
    title: '1-Hour Periodic Meeting (Video Call)',
    content: 'For monthly bookkeeping and CFO advisory clients',
    url: 'https://calendly.com/jandtaccounting/1-hour-periodic-meeting-video-call',
    audience: 'existing'
  }
];

const links = [
  {
    title: 'Internal Revenue Service',
    content: 'To make any federal tax payments or inquiries\nwww.irs.gov'
  },
  {
    title: 'California Franchise Tax Board',
    content: 'To make any California State tax payments or inquiries\nwww.ftb.ca.gov'
  },
  {
    title: 'Arizona Department of Revenue',
    content: 'For all Arizona tax issues and payments\nhttps://azdor.gov'
  },
  {
    title: 'Referral for Financial Planners and Advisors',
    content: 'Retirement and Investment Planning\nSteve Antinucci\nOn Point Wealth Management\n909-797-2000\nSteve@onpointwealth.com'
  },
  {
    title: 'Referral for Court ordered Forensic Accounting, Business Valuations, and Estate Fiduciary Services',
    content: 'Dennis Shogren\nShogren and Associates\n951-462-1406\nDennis@shogrenandassociates.com'
  },
  {
    title: 'Real Estate transactions and lending services',
    content: 'Anthony Campos\nArrive Real Estate\n951-258-2825\nAnthony@arrivelre.com\nwww.arrivelre.com'
  }
];

module.exports = { about, services, meetings, links };
