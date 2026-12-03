# Transporte de medição do Flow

O Data API deste projeto respondeu com timeout nas duas tentativas de 5 segundos,
mesmo com host e chave corretos. A instância possui `SUPABASE_DB_URL`. Somente o
Flow usa essa credencial interna já existente para acessar o mesmo banco.
Não há nova chave, DDL ou mudança nas rotinas de migração do GestãoClick.

O driver é `npm:postgres@3.4.8`, fixado, com uma conexão por instância,
`prepare:false`, conexão limitada a 5 segundos e SQL limitado a 5 segundos.
O adaptador mantém IDs idempotentes, duas tentativas, circuit breaker e histórico
de falhas. Os valores das credenciais nunca são registrados.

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
