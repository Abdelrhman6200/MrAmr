// Readable text for the usage log's events, in English and Arabic. Shared by the
// Activity page and the spreadsheet export (server/src/routes/admin.js).

const PAGES = {
  '/': ['the dashboard', 'الرئيسية'],
  '/tasks': ['Tasks', 'المهام'],
  '/projects': ['Projects', 'المشاريع'],
  '/projects/:id': ['a project', 'مشروع'],
  '/calendar': ['the calendar', 'التقويم'],
  '/centers': ['Centers', 'السناتر'],
  '/calls': ['Calls', 'المكالمات'],
  '/team': ['the team chart', 'الفريق'],
  '/reports': ['Reports', 'التقارير'],
  '/platform': ['the online platform', 'المنصة'],
  '/grades': ['Grades', 'الدرجات'],
  '/sops': ['SOPs', 'الإجراءات'],
  '/guides': ['the video guides', 'فيديوهات الشرح'],
  '/users': ['Users', 'المستخدمين'],
  '/audit': ['the audit log', 'سجل التعديلات'],
  '/activity': ['Activity', 'النشاط'],
  '/recurring': ['recurring tasks', 'المهام المتكررة'],
  '/settings': ['Settings', 'الإعدادات'],
};
const TABS = { leave: ['leave', 'الإجازات'], shifts: ['shifts', 'الورديات'], cover: ['deputies', 'النواب'], dept: ['by department', 'حسب القسم'], people: ['people', 'الأشخاص'], students: ['students', 'الطلاب'], mistakes: ['mistakes', 'الأخطاء'], roles: ['roles', 'الأدوار'] };

const ACTIONS = {
  'POST /tasks': ['Created a task', 'أنشأ مهمة'],
  'POST /tasks/batch': ['Created several tasks', 'أنشأ مهام متعددة'],
  'PATCH /tasks/:id': ['Updated a task', 'عدّل مهمة'],
  'DELETE /tasks/:id': ['Deleted a task', 'حذف مهمة'],
  'POST /tasks/:id/comments': ['Commented on a task', 'علّق على مهمة'],
  'DELETE /tasks/:id/comments/:commentId': ['Deleted a comment', 'حذف تعليق'],
  'POST /tasks/:id/checklist': ['Added a checklist step', 'أضاف خطوة'],
  'POST /tasks/:id/checklist/sop': ['Added the SOP steps to a task', 'أضاف خطوات الـ SOP لمهمة'],
  'PATCH /tasks/:id/checklist/:itemId': ['Ticked or edited a checklist step', 'علّم أو عدّل خطوة'],
  'DELETE /tasks/:id/checklist/:itemId': ['Removed a checklist step', 'حذف خطوة'],
  'POST /tasks/:id/attachments': ['Attached a file to a task', 'أرفق ملفًا بمهمة'],
  'DELETE /tasks/:id/attachments/:fileId': ['Removed a file from a task', 'حذف ملفًا من مهمة'],
  'POST /tasks/:id/review': ['Reviewed a task', 'راجع مهمة'],
  'POST /tasks/approve': ['Approved several lists', 'وافق على قوايم'],
  'POST /projects': ['Created a project', 'أنشأ مشروعًا'],
  'PATCH /projects/:id': ['Updated a project', 'عدّل مشروعًا'],
  'DELETE /projects/:id': ['Deleted a project', 'حذف مشروعًا'],
  'POST /leave': ['Asked for leave', 'طلب إجازة'],
  'POST /leave/:id/decide': ['Decided a leave request', 'ردّ على طلب إجازة'],
  'PUT /shifts/:userId': ['Set someone’s shifts', 'حدد ورديات شخص'],
  'POST /delegations': ['Set a deputy', 'حدد نائبًا'],
  'DELETE /delegations/:id': ['Removed a deputy', 'شال نائبًا'],
  'POST /delegations/handover': ['Handed over someone’s work', 'سلّم شغل شخص'],
  'POST /users': ['Added a person', 'أضاف شخصًا'],
  'POST /users/import': ['Imported people from a sheet', 'استورد أشخاصًا من ملف'],
  'PATCH /users/:id': ['Updated a person', 'عدّل بيانات شخص'],
  'PUT /users/passwords': ['Moved the date the old passwords stop working', 'غيّر معاد وقف كلمات السر القديمة'],
  'POST /users/:id/reset-link': ['Made a password reset link', 'عمل رابط تغيير كلمة السر'],
  'POST /auth/change-password': ['Changed their password', 'غيّر كلمة السر'],
  'POST /notifications/read-all': ['Marked all notifications read', 'علّم كل الإشعارات كمقروءة'],
  'POST /notifications/:id/read': ['Read a notification', 'قرأ إشعارًا'],
  'PUT /sops/:type': ['Edited a SOP', 'عدّل إجراءً'],
  'PUT /sops/role/:role': ['Edited a role’s SOP', 'عدّل إجراءات دور'],
  'POST /calls/lists': ['Created a call list', 'أنشأ قائمة مكالمات'],
  'POST /grades/assessments': ['Created an assessment', 'أنشأ اختبارًا'],
  'PUT /grades/assessments/:id/marks/:studentId': ['Entered a mark', 'سجّل درجة'],
  'POST /grades/students': ['Added a student', 'أضاف طالبًا'],
  'POST /grades/students/import': ['Imported students', 'استورد طلابًا'],
  'POST /duties/remind': ['Reminded the team about their weekly duties', 'فكّر الفريق بالمهام الأسبوعية'],
  'PUT /duties/roles/:role': ['Switched a role’s weekly checklist', 'غيّر القائمة الأسبوعية لدور'],
  'POST /push/subscribe': ['Turned on phone alerts', 'شغّل التنبيهات'],
  'POST /push/unsubscribe': ['Turned off phone alerts', 'قفل التنبيهات'],
  'POST /recurring': ['Set up recurring work', 'أضاف مهمة متكررة'],
  'POST /centers/rounds': ['Started an availability round', 'بدأ جولة توافر'],
  'PUT /platform/stats/:date': ['Entered the platform numbers', 'سجّل أرقام المنصة'],
  'POST /platform/progress/import': ['Imported students’ progress', 'استورد تقدم الطلاب'],
};

const VERBS = { POST: ['Created', 'أضاف'], PUT: ['Saved', 'حفظ'], PATCH: ['Updated', 'عدّل'], DELETE: ['Deleted', 'حذف'] };
const WHY = { 'wrong password': ['wrong password', 'كلمة سر غلط'], 'password expired': ['the password they were given has expired', 'كلمة السر القديمة انتهت'], 'inactive account': ['account is inactive', 'الحساب موقوف'], 'password reset': ['after a password reset', 'بعد تغيير كلمة السر'] };

// The page a view label points at: "/team?tab=leave" → "the team chart (leave)".
export function describePage(label, lang = 'en') {
  const i = lang === 'ar' ? 1 : 0;
  const [path, tab] = String(label).split('?tab=');
  const page = PAGES[path]?.[i] ?? path;
  return tab ? `${page} (${TABS[tab]?.[i] ?? tab})` : page;
}

// One event as a sentence: "Signed in", "Opened Tasks", "Created a task — failed".
export function describeEvent(event, lang = 'en') {
  const i = lang === 'ar' ? 1 : 0;
  const { kind, label } = event;
  if (kind === 'sign_in') return `${i ? 'سجّل دخول' : 'Signed in'}${label ? ` (${WHY[label]?.[i] ?? label})` : ''}`;
  if (kind === 'sign_in_failed') return `${i ? 'محاولة دخول فاشلة' : 'Failed sign-in'}${label ? ` (${WHY[label]?.[i] ?? label})` : ''}`;
  if (kind === 'view') return `${i ? 'فتح' : 'Opened'} ${describePage(label, lang)}`;
  // A change: a known phrase, else "<verb> <last thing in the path>".
  const [method, ...rest] = String(label).split(' ');
  const path = rest.join(' ');
  const noun = path.split('/').filter((s) => s && !s.startsWith(':')).pop() ?? '';
  const text = ACTIONS[label]?.[i] ?? `${VERBS[method]?.[i] ?? method} ${noun}`.trim();
  return event.status >= 400 ? `${text} — ${i ? 'ماتمش' : 'failed'}` : text;
}
