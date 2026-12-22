Transforme o Paseo em um canal privado de notificações push e ponto de entrada para triagem com IA nos seus servidores — **sem serviço push de terceiros, sem portas públicas e sem disparos automáticos de Agent**.

- **Envie alertas de qualquer tarefa ou serviço por um único endpoint HTTP privado**: Encaminhe alertas de cron jobs, scripts de backup, contêineres Docker, pipelines de CI e webhooks internos diretamente para seus dispositivos móveis e desktop pareados com uma única requisição JSON.
- **Inicie uma conversa com Agent já carregada com o contexto do alerta**: Quando algo falha, não é preciso copiar e colar logs — toque na notificação, confirme uma vez e inicie um Agent do Paseo com o contexto estruturado do evento e orientações de investigação configuradas no servidor. Reabrir a notificação no celular ou no desktop leva de volta à mesma conversa.

## Principais recursos

- **Caixa de entrada sincronizada no app (zero pushes perdidos)**: Acesse o **Paseo Notify** pela barra lateral (com um selo de não lidas em tempo real que fica vermelho quando há alertas `critical` não lidos) ou pela Central de Comandos no desktop. Filtre por status de leitura (`Não lidas` / `Todas`), origem, gravidade (`critical`, `error`, `warning`, `info`) e busca por título/corpo, com ações de leitura individuais e em lote. Se tocar em uma notificação do sistema falhar offline ou durante a reconexão, o alerta permanece não lido na caixa de entrada e recarrega automaticamente ao voltar online.
- **Três modos de entrega**: Push padrão (título + resumo de 120 caracteres), modo confidencial (`sensitive: true`, prévia genérica no push do sistema e prévia do corpo oculta na caixa de entrada; abra os detalhes para ler o texto completo) e modo silencioso (`silent: true`, apenas na caixa de entrada sem acordar o celular).
- **JSON mínimo ou mapeamento de webhooks sem código**: Envie `{ "title": "...", "body": "..." }` usando padrões do servidor, ou mapeie declarativamente payloads de webhooks de terceiros (como Alertmanager, Grafana ou Uptime Kuma) por remetente sem código adicional.
- **Anexos no host**: Anexe até 2 arquivos PNG, JPEG ou PDF (até 4 MiB cada), armazenados no seu host e visualizados dentro do Paseo via RPC autenticado do plugin.

## Configuração

1. Crie um diretório `paseo-notify/` exclusivo do proprietário no diretório do daemon do Paseo com `config.json` (`schemaVersion: 2`) e um arquivo por remetente em `callers/<callerId>.json`.
2. Armazene apenas hashes SHA-256 dos tokens dos remetentes (`pn_<keyId>.<secret>`), junto com políticas por remetente (`allowedSources`, `maxSeverity`, `allowAttachments`, `requireSensitive`, `allowSilentCritical`, `conversation`), padrões e `defaults.prompt` opcional no servidor.
3. Envie JSON para o endpoint HTTP privado (`127.0.0.1:6766` por padrão, ou um IP privado/LAN/Tailscale configurado; endereços públicos e curinga são recusados).

Consulte o README do repositório e `examples/` para configurações iniciais, comandos de geração de tokens e detalhes de migração a partir da v0.1.x.

## Tratamento de dados e limitações

- **Os dados permanecem no seu host**: O corpo completo dos eventos, tags, anexos e estado do SQLite permanecem no host do daemon (retidos por 30 dias por padrão via `retentionDays`). Pushes padrão enviam apenas o título e um resumo de 120 caracteres (`sensitive: true` substitui ambos por uma prévia genérica). O conteúdo do evento só é enviado a um provedor de modelo depois que você confirma explicitamente iniciar uma conversa com Agent.
- **Transporte privado**: O listener HTTP serve HTTP/1.1 em texto claro apenas em interfaces privadas. Use loopback com encaminhamento SSH ou proxy TLS local, ou vincule um IP privado em uma rede criptografada de forma independente como o Tailscale.
- **Escopo de daemon pessoal**: Feito para daemons pessoais do Paseo (`>= 0.20.3`). Os tokens isolam os remetentes HTTP; qualquer cliente pareado ao mesmo daemon pode visualizar as notificações da caixa de entrada.
