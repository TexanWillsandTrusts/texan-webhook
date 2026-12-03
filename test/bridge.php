<?php
// Execute with PHP CLI + PDO SQLite. The stub database translates MySQL syntax to SQLite for these isolated contracts.
define('ABSPATH', __DIR__ . '/');
function register_activation_hook($p, $cb) {}
function register_deactivation_hook($p, $cb) {}
function add_action($name, $cb) { $GLOBALS['hooks'][$name] = $cb; }
function register_rest_route($ns,$name,$route) { $GLOBALS['routes'][$ns . $name] = $route; }
function home_url() { return $GLOBALS['fixture_origin'] ?? 'https://wp-fixture.invalid'; }
function untrailingslashit($value) { return rtrim($value, '/'); }
function is_ssl() { return $GLOBALS['https'] ?? true; }
class WP_Error { public function __construct(public $code, public $message, public $data) {} }
function is_wp_error($value) { return $value instanceof WP_Error; }
class FixtureResponse {
    public $headers = [];
    public function __construct(public $data) {}
    public function header($k,$v) { $this->headers[$k] = $v; }
}
function rest_ensure_response($v) { return new FixtureResponse($v); }
class FixtureRequest {
    public function __construct(public $data = [], public $authorization = '') {}
    public $serviceHeader = '';
    function get_header($name) {
        if ($name === 'x-texan-messenger-authorization') return $this->serviceHeader;
        return $name === 'authorization' ? $this->authorization : '';
    }
    function get_json_params() { return $this->data; }
}
class FixtureDatabase {
    public $prefix = 'wp_';
    private $pdo;
    public function __construct($file) {
        $this->pdo = new PDO('sqlite:' . $file);
        $this->pdo->exec("CREATE TABLE IF NOT EXISTS wp_twt_messenger_receipts (digest TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL)");
    }
    public function prepare($sql, ...$args) {
        return [$sql, $args];
    }
    public function query($query) {
        if (is_string($query)) { // Only the bounded cleanup query is accepted in this fixture.
            if (!str_contains($query, 'INTERVAL 8 DAY')) throw new RuntimeException('Unexpected maintenance query');
            return $this->pdo->exec("DELETE FROM wp_twt_messenger_receipts WHERE created_at < datetime('now','-8 days')");
        }
        [$sql,$args] = $query;
        $sql = str_replace(['INSERT IGNORE','UTC_TIMESTAMP()','%s'], ['INSERT OR IGNORE','CURRENT_TIMESTAMP','?'], $sql);
        $stmt = $this->pdo->prepare($sql); $stmt->execute($args); return $stmt->rowCount();
    }
    public function get_var($query) {
        [$sql,$args] = $query; $stmt=$this->pdo->prepare(str_replace('%s','?',$sql));
        $stmt->execute($args); return $stmt->fetchColumn();
    }
    public function ageRecord($digest, $days) {
        $this->pdo->prepare("UPDATE wp_twt_messenger_receipts SET created_at=datetime('now',?) WHERE digest=?")->execute(["-$days days",$digest]);
    }
}
function check($condition, $why) { if (!$condition) throw new RuntimeException($why); $GLOBALS['checks']++; }
$checks = 0;
require __DIR__ . '/../wordpress/texan-messenger-bridge.php';
$hooks['rest_api_init']();
check(count($routes) === 2, 'Only two registered routes');
foreach ($routes as $route) check($route['methods'] === 'POST' && $route['permission_callback'] === 'twt_msg_authorize', 'POST-only route guard');
$req = new FixtureRequest();
check(!twt_msg_authorize($req), 'Disabled by default');
define('TWT_MESSENGER_ENABLED', true);
define('TWT_MESSENGER_SERVICE_TOKEN', str_repeat('s',45));
$bot = ['botId'=>'default', 'mode'=>'chat', 'contentAware'=>false, 'functions'=>[], 'mcpServers'=>[], 'embeddingsEnvId'=>''];
$bots = [$bot];
function get_option($key, $fallback) { return $key === 'mwai_chatbots' ? $GLOBALS['bots'] : $fallback; }
foreach ([[], [$bot, $bot], [array_merge($bot,['botId'=>'other'])], [array_merge($bot,['mode'=>'assistant'])],
          [array_merge($bot,['contentAware'=>true])], [array_merge($bot,['functions'=>['private']])],
          [array_merge($bot,['mcpServers'=>['unreviewed']])], [array_merge($bot,['embeddingsEnvId'=>'unreviewed'])]] as $unsafe) {
    $bots = $unsafe;
    check(!twt_msg_bot_ready(), 'Unreviewed or missing bot configuration fails closed.');
}
$bots = [$bot];
check(!twt_msg_authorize($req), 'Missing credential');
$req->authorization = 'Bearer ' . str_repeat('x',45);
check(!twt_msg_authorize($req), 'Wrong scoped credential');
$req->authorization = 'Bearer ' . TWT_MESSENGER_SERVICE_TOKEN;
check(twt_msg_authorize($req), 'Correct dedicated credential');
$https = false;
check(!twt_msg_authorize($req), 'Cleartext refused');
$https = true;
$req->serviceHeader = 'Bearer ' . TWT_MESSENGER_SERVICE_TOKEN;
$req->authorization = 'Basic synthetic';
check(!twt_msg_authorize($req), 'Production refuses the staging service header');
if ($test_origin = getenv('FIXTURE_STAGING_ORIGIN')) {
    $fixture_origin = $test_origin;
    check(twt_msg_authorize($req), 'Staging uses scoped header behind outer Basic');
    $req->serviceHeader = 'Bearer wrong';
    check(!twt_msg_authorize($req), 'Outer Basic cannot authorize the service');
    $req->authorization = 'Bearer ' . TWT_MESSENGER_SERVICE_TOKEN;
    check(!twt_msg_authorize($req), 'Staging rejects a production-shaped header');
    unset($fixture_origin);
}

$fixture = tempnam(sys_get_temp_dir(),'msg-claims-');
try {
    $wpdb = new FixtureDatabase($fixture);
    $mwai = new class {
        public $calls = 0; public $fail = false;
        public function simpleChatbotQuery($bot,$message,$params,$onlyReply) {
            check($bot === 'default' && $params === [] && $onlyReply === true, 'Use only preconfigured bot');
            $this->calls++;
            if ($this->fail) throw new RuntimeException('sensitive synthetic string');
            return 'synthetic reply';
        }
    };
    $digest = hash('sha256','fixture-id');
    $req->data = ['digest'=>$digest, 'message'=>'synthetic text'];
    $bad=new FixtureRequest($req->data + ['botId'=>'override']);
    check(twt_msg_draft($bad)->data['status'] === 400, 'Reject arbitrary bot selector');
    $draft=$routes['twt-messenger/v1/draft']['callback']($req);
    check($draft->data['state']==='drafted' && $draft->headers['Cache-Control']==='no-store, private', 'One draft and no-store');
    check(twt_msg_draft($req)['state']==='claimed' && $mwai->calls === 1, 'Concurrent duplicate suppressed');
    $finish=new FixtureRequest(['digest'=>$digest,'state'=>'sent']);
    check(twt_msg_finish($finish)['state']==='sent', 'Confirmed send recorded');
    check(twt_msg_finish($finish)['state']==='sent', 'Idempotent finalization');
    $wpdb = new FixtureDatabase($fixture);
    check(twt_msg_draft($req)['state']==='sent' && $mwai->calls===1, 'Reopened durable database suppresses repeat');
    $finish->data['state']='unconfirmed';
    check(twt_msg_finish($finish)->data['status']===503, 'Cannot downgrade confirmed send');
    $req->data['digest']=hash('sha256','fixture-uncertain');
    $mwai->fail=true;
    $err=twt_msg_draft($req);
    check($err->data['status']===503 && !str_contains($err->message,'sensitive'), 'Unknown draft error sanitized');
    check(twt_msg_draft($req)['state']==='claimed' && $mwai->calls===2, 'Unknown model invocation never repeated');
    $uncertain = $req->data['digest'];
    check(twt_msg_finish(new FixtureRequest(['digest'=>$uncertain,'state'=>'unconfirmed']))['state']==='unconfirmed','uncertain persists');
    check(!twt_msg_confirm_observed_send('bad') && !twt_msg_confirm_observed_send(hash('sha256','unseen')), 'invalid or missing receipt rejected');
    check(twt_msg_confirm_observed_send($uncertain) && twt_msg_confirm_observed_send($uncertain), 'confirmed settlement is idempotent');
    check(twt_msg_draft($req)['state']==='sent' && $mwai->calls===2,'reconciliation after observed delivery does not resend');
    $wpdb->ageRecord($digest,9);
    $hooks['twt_messenger_prune']();
    check(twt_msg_read_state($digest) === false && twt_msg_read_state($req->data['digest']) === 'sent','Only aged receipts cleaned');
    echo "Passed $checks WordPress bridge assertions.\n";
} finally { unlink($fixture); }
