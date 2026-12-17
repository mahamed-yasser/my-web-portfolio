// Single source of truth for portfolio data
export interface Profile {
  name: string
  title: string
  bio: string
  location: string
  avatarUrl: string
  githubUrl: string
  email: string
  whatsappNumber: string
  whatsappUrl: string
  telegramUsername: string
  telegramUrl: string
  linkedinUrl: string
  socials: SocialLink[]
  repos: Repo[]
  projects: PortfolioProject[]
  skills: SkillData
  experience: ExperienceEntry[]
  education: EducationEntry[]
}

export interface SocialLink {
  platform: string
  url: string
  label: string
}

export interface Repo {
  name: string
  description: string
  htmlUrl: string
  language: string | null
  stars: number
  updatedAt: string
}

export interface PortfolioProject {
  title: string
  category: 'web' | 'automation' | 'tool' | 'experiment'
  description: string
  longDescription?: string
  problem?: string
  solution?: string
  approach?: string
  technicalImplementation?: string
  responsibilities?: string[]
  challenges?: string[]
  results?: string[]
  techStack: string[]
  image?: string
  screenshots?: string[]
  liveUrl?: string
  githubUrl: string
  featured?: boolean
}

export interface SkillData {
  languages: string[]
  frameworks: string[]
  tools: string[]
  softSkills: string[]
}

export interface ExperienceEntry {
  role: string
  organization: string
  period: string
  description: string
  technologies: string[]
}

export interface EducationEntry {
  degree: string
  institution: string
  period: string
  description: string
}

export const profile: Profile = {
  name: 'Mahamed Yasser',
  title: 'Web & Python Developer | Video Editor',
  bio: 'Self-taught developer building websites, web applications, Python automation and video tools, and interactive 3D experiences.',
  location: 'Qalyubia, Egypt',
  avatarUrl: 'https://avatars.githubusercontent.com/u/225742058?v=4',
  githubUrl: 'https://github.com/mahamed-yasser',
  email: 'mahamedwow1@gmail.com',
  whatsappNumber: '01118003625',
  whatsappUrl: 'https://wa.me/201118003625',
  telegramUsername: '@Mahamed_Yasser',
  telegramUrl: 'https://t.me/Mahamed_Yasser',
  linkedinUrl: 'https://www.linkedin.com/in/mahamed-yasser-00b43a392',
  socials: [
    { platform: 'github', url: 'https://github.com/mahamed-yasser', label: 'GitHub' },
    { platform: 'email', url: 'mailto:mahamedwow1@gmail.com', label: 'Email' },
    { platform: 'linkedin', url: 'https://www.linkedin.com/in/mahamed-yasser-00b43a392', label: 'LinkedIn' }
  ],
  repos: [
    {
      name: 'platform',
      description: 'E-Sentry Academy: Arabic learning platform demo/prototype with courses, exams and forum, plus a local Node.js/SQLite server prototype.',
      htmlUrl: 'https://github.com/mahamed-yasser/platform',
      language: 'JavaScript',
      stars: 1,
      updatedAt: '2026-11-24'
    },
    {
      name: 'srt-toolkit',
      description: 'Python CLI to fix, shift, sync, merge, split, clean and convert SRT subtitles, Arabic-friendly, with batch mode, tests and CI.',
      htmlUrl: 'https://github.com/mahamed-yasser/srt-toolkit',
      language: 'Python',
      stars: 0,
      updatedAt: '2026-11-25'
    },
    {
      name: 'clipcutter',
      description: 'Python and FFmpeg CLI to trim, join, reframe to 9:16 and subtitle videos, including folder batch mode, tests and CI.',
      htmlUrl: 'https://github.com/mahamed-yasser/clipcutter',
      language: 'Python',
      stars: 0,
      updatedAt: '2026-11-25'
    },
    {
      name: 'stockflow',
      description: 'Node.js and SQLite local demo for inventory, orders and reorder lists, with fictional data and automated tests.',
      htmlUrl: 'https://github.com/mahamed-yasser/stockflow',
      language: 'JavaScript',
      stars: 0,
      updatedAt: '2026-11-24'
    }
  ],
  projects: [
    {
      title: 'E-Sentry Academy',
      category: 'web',
      description: 'Arabic learning platform demo/prototype with courses, lessons, exams, a forum and an admin view.',
      longDescription: 'A demo/prototype, not a production service: the static front end covers dashboards, courses, lessons, exams and a forum, and an optional local Node.js/SQLite server prototype handles accounts, sessions, server-scored exams and forum moderation.',
      techStack: ['JavaScript', 'HTML', 'CSS', 'Node.js', 'SQLite'],
      image: '/work/academy.jpg',
      githubUrl: 'https://github.com/mahamed-yasser/platform',
      featured: true
    },
    {
      title: 'SRT Toolkit',
      category: 'tool',
      description: 'Python CLI for Arabic-friendly SRT/VTT subtitle fixing, shifting, syncing, merging, splitting and cleaning.',
      longDescription: 'A tested Python command-line tool that fixes, shifts, syncs, merges, splits, cleans and converts SRT subtitles (including Arabic text and WebVTT output), with batch mode, automated tests and CI.',
      techStack: ['Python', 'CLI', 'SRT', 'WebVTT', 'Tests', 'CI'],
      image: '/work/srt-toolkit.svg',
      githubUrl: 'https://github.com/mahamed-yasser/srt-toolkit',
      featured: true
    },
    {
      title: 'ClipCutter',
      category: 'automation',
      description: 'Python and FFmpeg CLI to trim, join, reframe to 9:16 and subtitle videos, including folder batch mode.',
      longDescription: 'A tested Python command-line tool built on FFmpeg for trimming and joining clips, reframing video to 9:16, adding subtitles and processing whole folders in batch mode, with automated tests and CI.',
      techStack: ['Python', 'FFmpeg', 'CLI', 'Video', 'Tests', 'CI'],
      image: '/work/clipcutter.svg',
      githubUrl: 'https://github.com/mahamed-yasser/clipcutter',
      featured: true
    },
    {
      title: 'StockFlow',
      category: 'web',
      description: 'Node.js and SQLite local demo for inventory, orders and reorder lists, using fictional data.',
      longDescription: 'A local business-app demo built with Node.js and SQLite for tracking inventory, orders and reorder lists for a small shop. It uses fictional data, runs locally and includes automated tests.',
      techStack: ['Node.js', 'SQLite', 'JavaScript', 'Tests'],
      image: 'https://raw.githubusercontent.com/mahamed-yasser/stockflow/main/docs/02-dashboard.png',
      githubUrl: 'https://github.com/mahamed-yasser/stockflow',
      featured: true
    }
  ],
  skills: {
    languages: ['Python', 'JavaScript (ES6+)', 'HTML5/CSS3', 'Bash/Shell', 'TypeScript'],
    frameworks: ['React (Learning)', 'Node.js (Basic)', 'Flask (Basic)', 'FastAPI', 'Three.js / WebGL', 'Telethon'],
    tools: ['Git & GitHub', 'FFmpeg', 'Docker', 'VS Code', 'Adobe Premiere Pro', 'DaVinci Resolve', 'Cloudflare Pages', 'Vercel'],
    softSkills: ['Problem Solving', 'Self-Learning', 'Attention to Detail', 'Creative Thinking', 'AI-Assisted Development', 'Prompt Engineering']
  },
  experience: [
    {
      role: 'Self-Taught Web & Python Developer',
      organization: 'Freelance / Personal Projects',
      period: '2024 - Present',
      description: 'Building web applications, Python automation and video tools through dedicated self-study and practical projects.',
      technologies: ['Python', 'Web Development', 'Automation', 'Video Editing']
    }
  ],
  education: [
    {
      degree: 'Thanaweya Amma (General Secondary)',
      institution: 'Ministry of Education, Egypt',
      period: 'Currently Studying',
      description: 'Pursuing secondary education while building technical skills through online courses and hands-on projects.'
    }
  ]
}
