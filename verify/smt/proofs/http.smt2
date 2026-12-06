(set-logic ALL)
(declare-datatypes () ((Tag absent permission auth conflict corrupt storage invalid)))
(declare-const tag Tag)
(declare-const oversized Bool)
(define-fun status () Int
 (ite (= tag absent) 404 (ite (= tag permission) 403 (ite (= tag auth) 401
 (ite (= tag conflict) 409 (ite (= tag corrupt) 500 (ite (and (= tag storage) oversized) 413 400)))))))
(assert (= status 401))
(check-sat)
(assert (distinct tag auth))
(check-sat)
