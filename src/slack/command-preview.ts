// Publish only fixed literals, never shell arguments or output. This is not a shell parser.
const exact = new Map([
  ["fail2ban-client status sshd", "Статус Fail2Ban · fail2ban-client status sshd"],
  ["git status --short", "Стан Git · git status --short"],
  ["git diff --check", "Перевірка Git diff · git diff --check"],
  ["npm test", "Запуск тестів · npm test"],
  ["pnpm test", "Запуск тестів · pnpm test"],
  ["node --version", "Версія Node.js · node --version"],
  ["pi --version", "Версія Pi · pi --version"],
  ["uptime", "Час роботи хоста · uptime"],
]);
const categories = new Map([
  ["ssh", "SSH"], ["journalctl", "Перегляд системного журналу"],
  ["systemctl", "Керування системними сервісами"], ["fail2ban-client", "Команда Fail2Ban"],
  ["git", "Команда Git"], ["npm", "Команда npm"], ["pnpm", "Команда pnpm"],
  ["python3", "Запуск Python"], ["node", "Запуск Node.js"],
  ["sqlcl", "Команда Oracle SQLcl"], ["curl", "Мережевий запит curl"],
]);

export function commandPreview(args: unknown): string {
  const command = (args as { command?: unknown } | undefined)?.command;
  if (typeof command === "string") {
    const fixed = exact.get(command);
    if (fixed) return fixed;
    const branch = /^ssh[ \t]+(ms(?:[1-9]|1[0-5]))(?:\.apex\.rest)?(?=$|[ \t])/u.exec(command)?.[1];
    if (branch) return `SSH на ${branch} · аргументи приховано`;
    const word = /^[ \t]*([a-z0-9-]+)(?=$|[ \t])/u.exec(command)?.[1];
    const category = word && categories.get(word);
    if (category) return `${category} · аргументи приховано`;
  }
  return "Виконую командний крок · аргументи приховано";
}
