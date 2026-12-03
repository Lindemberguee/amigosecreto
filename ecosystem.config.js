// Configuração do pm2:  pm2 start ecosystem.config.js
module.exports = {
  apps: [
    {
      name: 'amigo-secreto',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,          // precisa ser 1: o estado do sorteio fica em um arquivo
      exec_mode: 'fork',
      autorestart: true,
      watch: false,          // não reiniciar quando state.json mudar
      max_memory_restart: '200M',
      env: {
        NODE_ENV: 'production',
        PORT: 7735,
        // ADMIN_PASSWORD: 'defina-aqui',  // opcional; senão usa admin-senha.txt
      },
    },
  ],
};
