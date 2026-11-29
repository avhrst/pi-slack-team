export interface CommandPreview { title: string; code?: string }

// Only literal commands or a closed grammar of safe verbs, options and units
// are rendered verbatim. Never publish a caller-supplied path, URL or script.
const exact = new Map([
  ["fail2ban-client status", "Статус Fail2Ban"],
  ["fail2ban-client status sshd", "Статус Fail2Ban для SSH"],
  ["git status --short", "Стан Git"],
  ["git status --short --branch", "Стан Git і поточна гілка"],
  ["git diff --check", "Перевірка Git diff"],
  ["npm test", "Запуск тестів"],
  ["pnpm test", "Запуск тестів"],
  ["npm run lint", "Запуск лінтера"],
  ["npm run typecheck", "Перевірка типів"],
  ["npm run build", "Збірка проєкту"],
  ["node --version", "Версія Node.js"],
  ["pi --version", "Версія Pi"],
  ["uptime", "Час роботи хоста"],
  ["df -h", "Вільне місце на дисках"],
  ["free -h", "Використання памʼяті"],
  ["ls -la", "Перелік файлів у поточній теці"],
]);
const safeUnit = "(?:sshd?|fail2ban|ufw|apache2|httpd|tomcat)(?:\\.service)?";
const safeSystemctl = new RegExp(`^systemctl (?:status|is-active|is-enabled) ${safeUnit}(?: --no-pager)?$`, "u");
const safeJournalctl = new RegExp(`^journalctl -u ${safeUnit}(?: -n [1-9][0-9]{0,2})?(?: --no-pager)?$`, "u");
const categories = new Map([
  ["ssh", "SSH"], ["journalctl", "Перегляд системного журналу"],
  ["systemctl", "Керування системними сервісами"], ["fail2ban-client", "Команда Fail2Ban"],
  ["git", "Команда Git"], ["npm", "Команда npm"], ["pnpm", "Команда pnpm"],
  ["python3", "Запуск Python"], ["node", "Запуск Node.js"],
  ["sqlcl", "Команда Oracle SQLcl"], ["curl", "Мережевий запит curl"],
  ["rg", "Пошук у файлах"], ["grep", "Пошук у тексті"], ["ls", "Перелік файлів"],
  ["find", "Пошук файлів"], ["timeout", "Запуск із лімітом часу"],
]);

export function commandPreview(args: unknown): CommandPreview {
  const command = (args as { command?: unknown } | undefined)?.command;
  if (typeof command === "string") {
    const fixed = exact.get(command);
    if (fixed) return { title: fixed, code: command };
    // The character guard also excludes line terminators which JS `$` can match before.
    if (command.length > 0 && command.length <= 100 && !/[^a-z0-9. -]/u.test(command)) {
      if (safeSystemctl.test(command)) return { title: "Стан системного сервісу", code: command };
      if (safeJournalctl.test(command)) return { title: "Перегляд системного журналу", code: command };
    }
    const branch = /^ssh[ \t]+(ms(?:[1-9]|1[0-5]))(\.apex\.rest)?(?=$|[ \t])/u.exec(command);
    if (branch) return { title: `SSH на ${branch[1]} · аргументи приховано`, code: `ssh ${branch[1]}${branch[2] ?? ""} …` };
    const word = /^[ \t]*([a-z0-9-]+)(?=$|[ \t])/u.exec(command)?.[1];
    const category = word && categories.get(word);
    if (category) return { title: `${category} · аргументи приховано`, code: `${word} …` };
  }
  return { title: "Виконую командний крок · аргументи приховано" };
}
