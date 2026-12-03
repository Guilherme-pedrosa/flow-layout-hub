> CANCELADO em03/12/2026 por decisao do usuario: WAI adormecido. O entrypoint
> manual foi restaurado exatamente ao pre-task5903c19, sem bootstrap/medidor,
> e o novo reader responde410 sem imports ou acesso ao banco. Nao repetir
> probes, monitoramento, reinicio ou pausa. Helpers e schema ficaram apenas
> para auditoria/historico; nao sao carregados pela migracao manual.

# Transporte de medição do Flow

O Data API deste projeto respondeu com timeout nas duas tentativas de 5 segundos,
mesmo com host e chave corretos. A instância possui `SUPABASE_DB_URL`. Somente o
Flow usa essa credencial interna já existente para acessar o mesmo banco.
Não há nova chave, DDL ou mudança nas rotinas de migração do GestãoClick.

O driver `npm:postgres@3.4.8` entra no bundle por import estatico no grafo Deno,
antes do bootstrap. O modulo testavel recebe o connector e nunca usa import
no caminho de uma chamada. Ha uma conexao por instancia, `prepare:false`,
limite de conexao de 5 segundos e `statement_timeout` de 5 segundos.
Cada tentativa possui ainda deadline TOTAL de 5 segundos, incluindo checkout,
conexao e SQL. Uma operacao vencida nao inicia instrucoes seguintes nem
confirma sucesso. O leitor usa o mesmo deadline; o writer preserva IDs
idempotentes, duas tentativas, circuit breaker e historico de falhas.
As credenciais nunca sao registradas.

As gravações chamam exclusivamente `api_metering_record`, `api_metering_register`
e `api_metering_report_failure`, que continuam `SECURITY INVOKER`. Cada transação
usa `SET LOCAL ROLE service_role` e parâmetros vinculados. Não há SQL recebido
pela rede nem mudança nas permissões do schema.

O leitor é o endereço fixo
`https://qxxhwzxxneciskhemqmi.supabase.co/functions/v1/api-metering-read`.
Ele aceita somente POST com JSON `{}` e o header `x-wedo-metering-token` já usado
pelo servidor do painel. A transação é read-only, usa `SET LOCAL ROLE anon` e
chama a função existente `api_metering_dashboard_snapshot()`. Essa função mantém
a conferência do hash da capability, o projeto fixo e a janela de três dias.
O header é passado em `request.headers` por parâmetro e só durante a transação.
Não se aceitam URL, SQL, projeto ou credenciais no corpo.

O leitor requer `verify_jwt=false` na configuração da função: a autorização
continua sendo a capability privada validada no SQL. Os dez outros projetos
continuam usando o RPC REST. O leitor auxiliar não é uma chamada ao GC/Auvo e não
altera o manifesto das funções que efetivamente acessam os provedores.

Publicar os entrypoints `migrate-gestaoclick` e `api-metering-read`, incluindo seus
helpers. Conferir preflight `Sink=ready`, `Transport=postgres`, `Rpc=db_ready`,
registro real no banco e resposta do leitor com a capability existente. Boot e
leitura do painel não comprovam nem criam uma chamada ao provedor.

Referências: [conexão Postgres em Edge Functions](https://supabase.com/docs/guides/functions/connect-to-postgres)
e [driver Postgres.js 3.4.8](https://github.com/porsager/postgres/tree/v3.4.8).
